<?php

declare(strict_types=1);

use Illuminate\Container\Container;
use Illuminate\Contracts\Auth\Access\Authorizable;
use Illuminate\Contracts\Auth\Authenticatable;
use Illuminate\Contracts\Auth\Factory as AuthFactory;
use Illuminate\Foundation\Application;
use Illuminate\Support\Facades\Broadcast;
use Vaulter\Collaboration\Contracts\HostUserResolver;
use Vaulter\Collaboration\Drain\DrainWaiter;
use Vaulter\Collaboration\HostUserResolver as DefaultHostUserResolver;
use Vaulter\Collaboration\Providers\CollaborationRegistrar;
use Vaulter\Collaboration\Revocation\ControlTransport;
use Vaulter\Collaboration\VaulterCollaborationServiceProvider;
use Vaulter\Documents\State\PendingMarker;
use Vaulter\Kernel;
use Vaulter\ValueObjects\Access\ActorRef;

it('binds the host user resolver in an isolated container', function (): void {
    $app = new Application;
    Container::setInstance($this->app);
    $app->instance(AuthFactory::class, $this->app->make(AuthFactory::class));

    (new CollaborationRegistrar)->register($app);

    expect($app->make(HostUserResolver::class))->toBeInstanceOf(DefaultHostUserResolver::class);
});

it('registers the room channel under the channel prefix of the documents and rejects a user that cannot be authorized', function (): void {
    config()->set('vaulter-documents.broadcast.channel_prefix', 'host.documents');
    $callback = null;
    Broadcast::shouldReceive('channel')->once()->withArgs(function (string $name, Closure $authorize) use (&$callback): bool {
        $callback = $authorize;

        return $name === 'host.documents.{roomId}';
    });

    (new CollaborationRegistrar)->register($this->app);
    (new CollaborationRegistrar)->boot($this->app);

    expect($callback)->toBeInstanceOf(Closure::class)
        ->and($callback(Mockery::mock(Authenticatable::class), 123))->toBeFalse();
});

it('preserves host transient, cached singleton, scoped, instance and alias SPI bindings across kernel boot', function (): void {
    $app = new Application;
    Container::setInstance($this->app);
    $app->instance('translator', $this->app->make('translator'));

    $provider = new VaulterCollaborationServiceProvider($app);
    $provider->register();

    $transportFactory = static fn (): ControlTransport => new class implements ControlTransport
    {
        public function name(): string
        {
            return 'host-custom';
        }

        public function publish(string $message): void {}
    };
    $waiterFactory = static fn (): DrainWaiter => new class implements DrainWaiter
    {
        public function wait(PendingMarker $marker, Closure $settled, int $deadlineSeconds): bool
        {
            return true;
        }
    };
    $customResolver = new class implements HostUserResolver
    {
        public function find(ActorRef $principal): ?Authorizable
        {
            return null;
        }
    };

    $app->bind(ControlTransport::class, $transportFactory);
    $app->singleton(DrainWaiter::class, $waiterFactory);
    $app->instance(HostUserResolver::class, $customResolver);

    // Resolving a transient binding before Kernel must not convert it into a singleton.
    $beforeTransport = $app->make(ControlTransport::class);
    $cachedWaiter = $app->make(DrainWaiter::class);

    // Simulate Kernel triggering beforeResolving and CollaborationRegistrar overwriting defaults.
    $app->bind(Kernel::class, static fn (): stdClass => new stdClass);
    $app->make(Kernel::class);
    (new CollaborationRegistrar)->register($app);

    $provider->boot();

    $firstTransport = $app->make(ControlTransport::class);
    $secondTransport = $app->make(ControlTransport::class);

    expect($app->isShared(ControlTransport::class))->toBeFalse()
        ->and($firstTransport)->not->toBe($beforeTransport)
        ->and($firstTransport)->not->toBe($secondTransport)
        ->and($app->isShared(DrainWaiter::class))->toBeTrue()
        ->and($app->make(DrainWaiter::class))->toBe($cachedWaiter)
        ->and($app->make(HostUserResolver::class))->toBe($customResolver);

    // Also verify scoped and alias bindings are preserved.
    $scopedApp = new Application;
    Container::setInstance($this->app);
    $scopedApp->instance('translator', $this->app->make('translator'));

    $scopedProvider = new VaulterCollaborationServiceProvider($scopedApp);
    $scopedProvider->register();

    $scopedApp->scoped(ControlTransport::class, $transportFactory);
    $scopedApp->instance('custom.host.resolver', $customResolver);
    $scopedApp->alias('custom.host.resolver', HostUserResolver::class);

    $scopedApp->bind(Kernel::class, static fn (): stdClass => new stdClass);
    $scopedApp->make(Kernel::class);
    (new CollaborationRegistrar)->register($scopedApp);

    $scopedProvider->boot();

    $scopedInstance = $scopedApp->make(ControlTransport::class);
    expect($scopedApp->isShared(ControlTransport::class))->toBeTrue()
        ->and($scopedApp->make(ControlTransport::class))->toBe($scopedInstance)
        ->and($scopedApp->make(HostUserResolver::class))->toBe($customResolver);

    $scopedApp->forgetScopedInstances();
    expect($scopedApp->make(ControlTransport::class))->not->toBe($scopedInstance);
});
