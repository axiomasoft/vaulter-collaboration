<?php

declare(strict_types=1);

namespace Vaulter\Collaboration;

use Closure;
use Illuminate\Container\Container as LaravelContainer;
use Illuminate\Support\ServiceProvider;
use Override;
use Packman\Attributes\Api;
use Packman\Foundation\Concerns\RegistersPackageRegistrars;
use Packman\Foundation\Contracts\PackageRegistrar;
use Vaulter\Collaboration\Contracts\HostUserResolver;
use Vaulter\Collaboration\Drain\DrainWaiter;
use Vaulter\Collaboration\Providers\CollaborationPackageRegistrar;
use Vaulter\Collaboration\Revocation\ControlTransport;
use Vaulter\Kernel;
use Vaulter\Modules\OffersModules;

/**
 * Vaulter Collaboration — real-time Yjs collaboration log, hub verification, and revocation transport. Registers Packman facets and offers {@see CollaborationModule}.
 */
#[Api(since: '1.0')]
final class VaulterCollaborationServiceProvider extends ServiceProvider
{
    use OffersModules;
    use RegistersPackageRegistrars {
        RegistersPackageRegistrars::register as protected registerRegistrars;
        RegistersPackageRegistrars::boot as protected bootRegistrars;
    }

    /** @var list<class-string<PackageRegistrar>> */
    protected const array REGISTRARS = [
        CollaborationPackageRegistrar::class,
    ];

    /** @var array<class-string, array<string, mixed>> */
    private array $capturedHostBindings = [];

    private bool $hostBindingsCaptured = false;

    #[Override]
    public function register(): void
    {
        if ($this->moduleProviderRegistered()) {
            return;
        }

        $this->preserveHostSpiBindings([
            HostUserResolver::class,
            DrainWaiter::class,
            ControlTransport::class,
        ]);

        $this->registerRegistrars();
    }

    public function boot(): void
    {
        if ($this->moduleProviderBooted()) {
            return;
        }

        $this->restoreHostSpiBindings();
        $this->loadTranslationsFrom(__DIR__.'/../resources/lang', 'vaulter-collaboration');
        $this->bootRegistrars();
        $this->markModuleProviderBooted();
    }

    /** @param list<class-string> $contracts */
    private function preserveHostSpiBindings(array $contracts): void
    {
        $capture = function () use ($contracts): void {
            if ($this->hostBindingsCaptured) {
                return;
            }

            $this->hostBindingsCaptured = true;
            $bindings = $this->app->getBindings();
            $hasInstance = Closure::bind(
                fn (string $abstract): bool => array_key_exists($abstract, $this->instances),
                $this->app,
                LaravelContainer::class,
            );
            $readInstance = Closure::bind(
                fn (string $abstract): mixed => $this->instances[$abstract] ?? null,
                $this->app,
                LaravelContainer::class,
            );
            $isScoped = Closure::bind(
                fn (string $abstract): bool => in_array($abstract, $this->scopedInstances, true),
                $this->app,
                LaravelContainer::class,
            );

            foreach ($contracts as $contract) {
                if (isset($bindings[$contract])) {
                    $cached = $bindings[$contract]['shared'] && $hasInstance($contract);
                    $this->capturedHostBindings[$contract] = [
                        'kind' => 'binding',
                        'concrete' => $bindings[$contract]['concrete'],
                        'shared' => $bindings[$contract]['shared'],
                        'scoped' => $isScoped($contract),
                        'hasCachedInstance' => $cached,
                        'cachedInstance' => $cached ? $readInstance($contract) : null,
                    ];
                } elseif ($hasInstance($contract)) {
                    $this->capturedHostBindings[$contract] = [
                        'kind' => 'instance',
                        'instance' => $readInstance($contract),
                    ];
                } elseif ($this->app->isAlias($contract)) {
                    $this->capturedHostBindings[$contract] = [
                        'kind' => 'alias',
                        'aliasTarget' => $this->app->getAlias($contract),
                    ];
                }
            }
        };

        $this->app->beforeResolving(Kernel::class, $capture);
        $this->app->booting(function () use ($capture): void {
            $capture();
            $this->restoreHostSpiBindings();
        });
    }

    private function restoreHostSpiBindings(): void
    {
        $writeCachedInstance = Closure::bind(
            function (string $abstract, mixed $value): void {
                $this->instances[$abstract] = $value;
            },
            $this->app,
            LaravelContainer::class,
        );

        foreach ($this->capturedHostBindings as $contract => $entry) {
            $kind = $entry['kind'] ?? null;

            if ($kind === 'binding' && ($entry['concrete'] ?? null) instanceof Closure) {
                if (($entry['scoped'] ?? false) === true) {
                    $this->app->scoped($contract, $entry['concrete']);
                } else {
                    $this->app->bind($contract, $entry['concrete'], ($entry['shared'] ?? false) === true);
                }

                if (($entry['hasCachedInstance'] ?? false) === true) {
                    $writeCachedInstance($contract, $entry['cachedInstance'] ?? null);
                }
            } elseif ($kind === 'instance') {
                $this->app->instance($contract, $entry['instance'] ?? null);
            } elseif ($kind === 'alias' && is_string($entry['aliasTarget'] ?? null)) {
                $this->app->alias($entry['aliasTarget'], $contract);
            }
        }
    }
}
