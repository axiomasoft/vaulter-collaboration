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
use ReflectionProperty;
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

    /**
     * @var array<class-string,
     *     array{kind: 'binding', concrete: Closure(mixed...): mixed, shared: bool, scoped: bool, hasCachedInstance: bool, cachedInstance: mixed}
     *     |array{kind: 'instance', instance: mixed}
     *     |array{kind: 'alias', aliasTarget: string}
     * >
     */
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
            $app = $this->app;
            if (!$app instanceof LaravelContainer) {
                return;
            }

            $bindingsProp = new ReflectionProperty(LaravelContainer::class, 'bindings');
            $instancesProp = new ReflectionProperty(LaravelContainer::class, 'instances');
            $scopedProp = new ReflectionProperty(LaravelContainer::class, 'scopedInstances');
            $aliasesProp = new ReflectionProperty(LaravelContainer::class, 'aliases');
            $rawBindings = $bindingsProp->getValue($app);
            $bindings = is_array($rawBindings) ? $rawBindings : [];
            $rawInstances = $instancesProp->getValue($app);
            $instances = is_array($rawInstances) ? $rawInstances : [];
            $rawScoped = $scopedProp->getValue($app);
            $scopedInstances = is_array($rawScoped) ? $rawScoped : [];
            $rawAliases = $aliasesProp->getValue($app);
            $aliases = is_array($rawAliases) ? $rawAliases : [];

            foreach ($contracts as $contract) {
                $binding = $bindings[$contract] ?? null;
                if (is_array($binding) && ($binding['concrete'] ?? null) instanceof Closure) {
                    $shared = (bool) ($binding['shared'] ?? false);
                    $cached = $shared && array_key_exists($contract, $instances);
                    $this->capturedHostBindings[$contract] = [
                        'kind' => 'binding',
                        'concrete' => $binding['concrete'],
                        'shared' => $shared,
                        'scoped' => in_array($contract, $scopedInstances, true),
                        'hasCachedInstance' => $cached,
                        'cachedInstance' => $cached ? $instances[$contract] : null,
                    ];
                } elseif (array_key_exists($contract, $instances)) {
                    $this->capturedHostBindings[$contract] = [
                        'kind' => 'instance',
                        'instance' => $instances[$contract],
                    ];
                } elseif (isset($aliases[$contract]) && is_string($aliases[$contract])) {
                    $this->capturedHostBindings[$contract] = [
                        'kind' => 'alias',
                        'aliasTarget' => $aliases[$contract],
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
        $app = $this->app;
        if (!$app instanceof LaravelContainer) {
            return;
        }

        $instancesProp = new ReflectionProperty(LaravelContainer::class, 'instances');

        foreach ($this->capturedHostBindings as $contract => $entry) {
            if ($entry['kind'] === 'binding') {
                if ($entry['scoped']) {
                    $app->scoped($contract, $entry['concrete']);
                } else {
                    $app->bind($contract, $entry['concrete'], $entry['shared']);
                }

                if ($entry['hasCachedInstance']) {
                    $instances = $instancesProp->getValue($app);
                    if (is_array($instances)) {
                        $instances[$contract] = $entry['cachedInstance'];
                        $instancesProp->setValue($app, $instances);
                    }
                }
            } elseif ($entry['kind'] === 'instance') {
                $app->instance($contract, $entry['instance']);
            } else {
                $app->alias($entry['aliasTarget'], $contract);
            }
        }
    }
}
