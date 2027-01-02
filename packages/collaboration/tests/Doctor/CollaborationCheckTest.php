<?php

declare(strict_types=1);

use Carbon\CarbonImmutable;
use Illuminate\Contracts\Redis\Factory as RedisFactory;
use Illuminate\Redis\Connections\Connection as RedisConnection;
use Packman\Doctor\Data\DoctorContext;
use Packman\Doctor\Data\DoctorFinding;
use Packman\Doctor\Enums\Severity as DoctorSeverity;
use Vaulter\Collaboration\Drain\DrainState;
use Vaulter\Collaboration\Providers\CollaborationRegistrar;
use Vaulter\Collaboration\Revocation\Transports\RedisControlTransport;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Compaction;
use Vaulter\Doctor\DoctorRunner;

/** @return list<DoctorFinding> */
function collaborationFindings(bool $production = false): array
{
    return app(DoctorRunner::class)->run(new DoctorContext(production: $production, probeStorage: false, sampleLimit: 1000, now: CarbonImmutable::now('UTC')), ['collaboration.hub'])->checks[0]->findings;
}

/** The suite's default cache store is `array`; the draining flag gets a shared one unless a test says otherwise. */
function configureHub(array $hub = [], ?string $drainStore = 'file'): void
{
    config([
        'vaulter-collaboration.hub' => [
            'url' => 'wss://hub.example.test', 'jwt_keys' => ['k1' => 'jwt-secret-value-0123456789-0123456789'], 'jwt_active_kid' => 'k1', 'issuer' => 'https://vaulter.test', 'webhook_secret' => 'webhook-secret-value', 'token_ttl' => 300,
            ...$hub,
        ],
        'vaulter-collaboration.drain.cache_store' => $drainStore,
    ]);
}

it('accepts complete collaboration settings and never prints a secret', function (): void {
    configureHub();

    $findings = collaborationFindings(production: true);

    expect($findings)->toHaveCount(1)
        ->and($findings[0]->code)->toBe('collaboration.hub_ok')
        ->and($findings[0]->evidence)->toBe(['jwt_keys_set' => true, 'jwt_active_kid_set' => true, 'issuer_set' => true, 'webhook_secret_set' => true, 'hub_url_set' => true, 'drain_cache_store' => 'file', 'drain_cache_driver' => 'file'])
        ->and(json_encode($findings))->not->toContain('jwt-secret-value-0123456789')->not->toContain('webhook-secret-value');
});

it('refuses a draining flag in a cache store no other process sees', function (?string $store, string $driver): void {
    configureHub(drainStore: $store);
    config(['cache.stores.local-only' => ['driver' => 'null']]);

    $finding = collaborationFindings()[0];

    expect($finding->code)->toBe('collaboration.drain_cache_local')
        ->and($finding->severity)->toBe(DoctorSeverity::Error)
        ->and($finding->evidence['drain_cache_driver'])->toBe($driver);
})->with([
    'the default store of the suite (array)' => [null, 'array'],
    'a null store' => ['local-only', 'null'],
]);

it('refuses a draining flag store that is not configured', function (): void {
    configureHub(drainStore: 'missing');

    expect(collaborationFindings()[0]->code)->toBe('collaboration.drain_cache_missing');
});

it('warns while the draining flag refuses the appends', function (): void {
    configureHub();
    app(DrainState::class)->begin();

    try {
        $finding = collaborationFindings()[0];
    } finally {
        app(DrainState::class)->release();
    }

    expect($finding->code)->toBe('collaboration.draining')
        ->and($finding->severity)->toBe(DoctorSeverity::Warning)
        ->and($finding->remediation)->toContain('vaulter:collaboration:drain --release');
});

it('reports missing, short, unanchored and reused keys, a missing issuer and a wide clock skew as errors', function (): void {
    configureHub(['jwt_keys' => [], 'jwt_active_kid' => null]);
    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_secrets_missing');

    configureHub(['jwt_keys' => ['k1' => 'same-0123456789-0123456789-0123456789'], 'webhook_secret' => 'same-0123456789-0123456789-0123456789']);
    $finding = collaborationFindings()[0];
    expect($finding->code)->toBe('collaboration.hub_secrets_invalid')
        ->and($finding->severity)->toBe(DoctorSeverity::Error)
        ->and(json_encode($finding))->not->toContain('same-0123456789');

    configureHub(['jwt_keys' => ['k1' => 'short'], 'jwt_active_kid' => 'k1']);
    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_secrets_invalid');

    configureHub(['jwt_active_kid' => 'gone']);
    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_secrets_invalid');

    configureHub(['issuer' => null]);
    config(['app.url' => null]);
    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_issuer_missing');

    configureHub(['clock_skew' => 31]);
    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_clock_skew');
});

it('requires wss:// in production only', function (): void {
    configureHub(['url' => 'ws://hub.example.test']);

    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_ok');

    $finding = collaborationFindings(production: true)[0];
    expect($finding->code)->toBe('collaboration.hub_url_insecure')->and($finding->severity)->toBe(DoctorSeverity::Error);

    configureHub(['url' => null]);
    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_url_missing');
});

it('refuses a room token lifetime above an hour', function (): void {
    configureHub(['token_ttl' => 3600]);

    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_token_ttl');
});

it('lists every collaboration problem, not only the first', function (): void {
    configureHub(['jwt_keys' => [], 'jwt_active_kid' => null, 'url' => null, 'token_ttl' => 0]);

    $codes = array_map(static fn (DoctorFinding $finding): string => $finding->code, collaborationFindings());

    expect($codes)->toBe(['collaboration.hub_secrets_missing', 'collaboration.hub_url_missing', 'collaboration.hub_token_ttl']);
});

it('repeats the collaboration configuration validation as one of the config validators', function (): void {
    configureHub(['jwt_keys' => ['k1' => 'same-0123456789-0123456789-0123456789'], 'webhook_secret' => 'same-0123456789-0123456789-0123456789']);

    $finding = app(DoctorRunner::class)->run(new DoctorContext(production: false, probeStorage: false, sampleLimit: 1000, now: CarbonImmutable::now('UTC')), ['core.config.valid'])->checks[0]->findings[0];

    expect($finding->severity)->toBe(DoctorSeverity::Error)
        ->and($finding->evidence['validator'])->toBe(CollaborationRegistrar::class);
});

it('warns when uncheckpointed collaboration tails lag past twice trigger_age', function (): void {
    Hub::configure();
    $node = Hub::document();
    Compaction::append($node, 'laggy-u1', seed: true);
    $this->travel(config('vaulter-collaboration.compaction.trigger_age', 600) * 2 + 10)->seconds();
    configureHub();

    $codes = array_map(static fn (DoctorFinding $finding): string => $finding->code, collaborationFindings());

    expect($codes)->toContain('collaboration.compaction_lag');
});

it('probes Redis control channel subscribers when control.transport is redis', function (): void {
    configureHub();
    config([
        'vaulter-collaboration.control.transport' => 'redis',
        'vaulter-collaboration.control.redis.connection' => 'control',
    ]);

    $zeroConn = Mockery::mock(RedisConnection::class);
    $zeroConn->shouldReceive('command')->once()->with('rawCommand', ['PUBSUB', 'NUMSUB', RedisControlTransport::CHANNEL])->andReturn([RedisControlTransport::CHANNEL, 0]);
    $zeroFactory = Mockery::mock(RedisFactory::class);
    $zeroFactory->shouldReceive('connection')->once()->with('control')->andReturn($zeroConn);
    $this->app->instance(RedisFactory::class, $zeroFactory);

    $zeroFinding = collaborationFindings()[0];
    expect($zeroFinding->code)->toBe('collaboration.control_redis_no_subscribers')
        ->and($zeroFinding->severity)->toBe(DoctorSeverity::Warning);

    $failFactory = Mockery::mock(RedisFactory::class);
    $failFactory->shouldReceive('connection')->once()->with('control')->andThrow(new RuntimeException('connection refused'));
    $this->app->instance(RedisFactory::class, $failFactory);

    $failFinding = collaborationFindings()[0];
    expect($failFinding->code)->toBe('collaboration.control_redis_unreachable')
        ->and($failFinding->severity)->toBe(DoctorSeverity::Warning);

    $okConn = Mockery::mock(RedisConnection::class);
    $okConn->shouldReceive('command')->once()->with('rawCommand', ['PUBSUB', 'NUMSUB', RedisControlTransport::CHANNEL])->andReturn([RedisControlTransport::CHANNEL, 2]);
    $okFactory = Mockery::mock(RedisFactory::class);
    $okFactory->shouldReceive('connection')->once()->with('control')->andReturn($okConn);
    $this->app->instance(RedisFactory::class, $okFactory);

    expect(collaborationFindings()[0]->code)->toBe('collaboration.hub_ok');
});

it('reports projection refusal before the lag threshold even with another pending head first', function (): void {
    Hub::configure();
    config()->set('vaulter-collaboration.compaction.trigger_updates', 1);
    Compaction::append(Hub::document(), 'first');
    Compaction::append(Hub::document(), 'second');
    $lease = Compaction::lease()[1];
    Hub::callV2('compaction/refuse', [
        'document' => $lease->nodeId, 'generation' => 0, 'lease_token' => $lease->token, 'reason' => 'projection_loss',
    ], null)->assertOk();
    configureHub();
    $finding = collaborationFindings()[0];
    expect($finding->code)->toBe('collaboration.compaction_refused')
        ->and($finding->message)->toContain('projection_loss', $lease->log->documentId, '1 time(s)')
        ->and($finding->remediation)->toContain('recover-refused');
});
