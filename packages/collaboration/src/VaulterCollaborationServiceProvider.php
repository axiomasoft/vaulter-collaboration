<?php

declare(strict_types=1);

namespace Vaulter\Collaboration;

use Closure;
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

    /** @var array<class-string, array{instance: ?object, binding: ?array{concrete: Closure, shared: bool}}> */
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

            foreach ($contracts as $contract) {
                if ($this->app->resolved($contract)) {
                    $this->capturedHostBindings[$contract] = ['instance' => $this->app->make($contract), 'binding' => null];
                } elseif (isset($bindings[$contract])) {
                    $this->capturedHostBindings[$contract] = ['instance' => null, 'binding' => $bindings[$contract]];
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
        foreach ($this->capturedHostBindings as $contract => $entry) {
            if ($entry['instance'] !== null) {
                $this->app->instance($contract, $entry['instance']);
            } elseif ($entry['binding'] !== null) {
                $this->app->bind($contract, $entry['binding']['concrete'], $entry['binding']['shared']);
            }
        }
    }
}
