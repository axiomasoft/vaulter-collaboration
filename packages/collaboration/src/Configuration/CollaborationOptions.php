<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Configuration;

use Illuminate\Support\Arr;
use Override;
use Packman\Attributes\Api;
use Packman\Attributes\Internal;
use Packman\Config\Contracts\OptionsFactory;
use Packman\Config\Data\SecretRef;
use Packman\Config\Exceptions\InvalidConfiguration;
use Packman\Config\Laravel\ConfigurationValidator;
use Vaulter\Collaboration\Data\RoomRef;
use Vaulter\Documents\Configuration\DocumentsOptions;
use Vaulter\Support\Identity;

/**
 * The typed reader of the `vaulter-collaboration` configuration root: the transport, the hub (URL, JWT key set and issuer, webhook secret,
 * token lifetime and clock skew), the control channel of revocations, the largest Yjs state a store may write, the protocol 2 limits, the compaction triggers and lease,
 * the drain deadline, flag store and append window, and the retention of receipts and closed generations. The room channel prefix
 * is the documents package's ({@see DocumentsOptions::channelPrefix()}): the comment events of a document broadcast on
 * the same channels.
 */
#[Api]
final readonly class CollaborationOptions implements OptionsFactory
{
    /** The hub's total retry deadline for one call (seconds), network time included: no retry arrives later. */
    public const int RETRY_HORIZON_SECONDS = 10;

    /**
     * @param array<array-key, mixed>           $values
     * @param array<int|string, SecretRef|null> $jwtKeyEntries
     */
    private function __construct(
        private array $values,
        private ?SecretRef $webhookSecret = null,
        private array $jwtKeyEntries = [],
        private string $roomPrefix = 'vaulter.documents',
        private ?string $defaultIssuer = null,
    ) {}

    /** @param array<array-key, mixed> $config */
    #[Override]
    public static function fromArray(array $config, string $path = 'vaulter-collaboration'): self
    {
        $validator = new ConfigurationValidator;
        $validator->rejectUnknownKeys($config, ['hub', 'control', 'max_state_bytes', 'mode', 'strict_profile', 'host_yjs_documents', 'limits', 'compaction', 'drain', 'receipts', 'retention', 'schedule'], $path);
        self::validateHostDocuments($validator, Arr::get($config, 'host_yjs_documents', []), $path.'.host_yjs_documents');
        $section = Arr::get($config, 'hub', []);
        if (!is_array($section)) {
            $validator->add($path.'.hub', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['url', 'jwt_keys', 'jwt_active_kid', 'issuer', 'webhook_secret', 'token_ttl', 'clock_skew', 'timestamp_tolerance', 'owner_lease_ttl'], $path.'.hub');
        }
        $section = Arr::get($config, 'control', []);
        if (!is_array($section)) {
            $validator->add($path.'.control', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['transport', 'redis', 'http'], $path.'.control');
        }
        $section = Arr::get($config, 'control.redis', []);
        if (!is_array($section)) {
            $validator->add($path.'.control.redis', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['connection'], $path.'.control.redis');
        }
        $section = Arr::get($config, 'control.http', []);
        if (!is_array($section)) {
            $validator->add($path.'.control.http', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['urls', 'timeout'], $path.'.control.http');
        }
        $section = Arr::get($config, 'limits', []);
        if (!is_array($section)) {
            $validator->add($path.'.limits', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['update_bytes', 'request_bytes'], $path.'.limits');
        }
        $section = Arr::get($config, 'compaction', []);
        if (!is_array($section)) {
            $validator->add($path.'.compaction', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['trigger_updates', 'trigger_bytes', 'trigger_age', 'strict_trigger_updates', 'strict_trigger_bytes', 'strict_trigger_age', 'lease_ttl'], $path.'.compaction');
        }
        $section = Arr::get($config, 'drain', []);
        if (!is_array($section)) {
            $validator->add($path.'.drain', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['restore_deadline', 'cache_store', 'max_append_tx'], $path.'.drain');
        }
        $section = Arr::get($config, 'receipts', []);
        if (!is_array($section)) {
            $validator->add($path.'.receipts', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['prune_enabled', 'retention_days'], $path.'.receipts');
            if (array_key_exists('prune_enabled', $section) && !is_bool($section['prune_enabled'])) {
                $validator->add($path.'.receipts.prune_enabled', 'must be a boolean');
            }
            if (array_key_exists('retention_days', $section) && (!is_int($section['retention_days']) || $section['retention_days'] < 1)) {
                $validator->add($path.'.receipts.retention_days', 'must be a positive integer');
            }
        }
        $section = Arr::get($config, 'retention', []);
        if (!is_array($section)) {
            $validator->add($path.'.retention', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['retired_generation_days'], $path.'.retention');
        }
        $section = Arr::get($config, 'schedule', []);
        if (!is_array($section)) {
            $validator->add($path.'.schedule', 'must be an array');
        } else {
            $validator->rejectUnknownKeys($section, ['collaboration_prune'], $path.'.schedule');
        }
        $validator->failIfAny();

        [$sanitized, $webhookSecret, $jwtKeyEntries] = self::extractSecrets($config);

        return new self($sanitized, $webhookSecret, $jwtKeyEntries);
    }

    private static function validateHostDocuments(ConfigurationValidator $validator, mixed $entries, string $path): void
    {
        if (!is_array($entries)) {
            $validator->add($path, 'must be an array');

            return;
        }

        foreach ($entries as $type => $entry) {
            $key = $path.'.'.$type;
            if (!is_string($type) || preg_match('/\A[a-z0-9-]+\/[a-z0-9-]+\z/', $type) !== 1 || str_starts_with($type, 'vaulter/')) {
                $validator->add($key, 'must use a non-reserved vendor/name key');
            }
            if (!is_array($entry)) {
                $validator->add($key, 'must be an array');

                continue;
            }

            $validator->rejectUnknownKeys($entry, ['schema_versions', 'state_formats'], $key);
            if (!self::isValidSchemaVersionList($entry['schema_versions'] ?? null)) {
                $validator->add($key.'.schema_versions', 'must be a nonempty list of distinct positive safe integers');
            }
            if (($entry['state_formats'] ?? null) !== ['yjs-update-v2']) {
                $validator->add($key.'.state_formats', 'must contain only yjs-update-v2');
            }
        }
    }

    private static function isValidSchemaVersionList(mixed $versions): bool
    {
        if (!is_array($versions) || !array_is_list($versions) || $versions === []) {
            return false;
        }

        $seen = [];
        foreach ($versions as $v) {
            if (!is_int($v) || $v <= 0 || $v > 9007199254740991 || isset($seen[$v])) {
                return false;
            }
            $seen[$v] = true;
        }

        return true;
    }

    /** Host context is captured as values; this snapshot never retains the config repository. */
    public function withContext(DocumentsOptions $documents, ?string $appUrl): self
    {
        return new self($this->values, $this->webhookSecret, $this->jwtKeyEntries, $documents->broadcast->channelPrefix, $appUrl);
    }

    public function channelPrefix(): string
    {
        return $this->roomPrefix;
    }

    /**
     * The room of one generation of a document: "<prefix>.<driveId>.<nodeId>.<epoch>".
     * The epoch is part of the name, so a room opened before a restore can never be
     * confused with the one opened after it.
     */
    public function room(mixed $driveId, mixed $nodeId, int $epoch): string
    {
        return $this->channelPrefix().'.'.Identity::stringify($driveId).'.'.Identity::stringify($nodeId).'.'.$epoch;
    }

    /** The parts of a room name, or null when it is not exactly one this installation issues. */
    public function parseRoom(string $room): ?RoomRef
    {
        $prefix = $this->channelPrefix().'.';
        if (!str_starts_with($room, $prefix)) {
            return null;
        }

        $parts = explode('.', substr($room, strlen($prefix)));
        if (count($parts) !== 3) {
            return null;
        }

        [$driveId, $nodeId, $epoch] = $parts;
        if ($driveId === '' || $nodeId === '' || !ctype_digit($epoch) || ($epoch !== '0' && str_starts_with($epoch, '0'))) {
            return null;
        }

        $generation = filter_var($epoch, FILTER_VALIDATE_INT);

        return $generation === false ? null : new RoomRef(driveId: $driveId, nodeId: $nodeId, epoch: $generation);
    }

    /** The largest binary Yjs state a collaboration store may write. */
    public function maxStateBytes(): int
    {
        $value = $this->value(key: 'vaulter-collaboration.max_state_bytes', default: 16777216);

        return is_numeric($value) && (int) $value > 0 ? (int) $value : 16777216;
    }

    /**
     * When an edit counts as saved under protocol 2: `buffered` (the default) or `durable`.
     *
     * @throws InvalidConfiguration for any other value
     */
    public function mode(): string
    {
        $value = $this->value(key: 'vaulter-collaboration.mode', default: 'buffered');
        if (!in_array($value, ['buffered', 'durable'], true)) {
            throw InvalidConfiguration::forMessage('[Vaulter] vaulter-collaboration.mode must be "buffered" or "durable".');
        }

        return $value;
    }

    #[Internal]
    public function strictProfile(): bool
    {
        return $this->value('vaulter-collaboration.strict_profile', false) === true;
    }

    public function supportsHostYjsDocument(string $documentType, string $stateFormat, int $schemaVersion): bool
    {
        /** @var array<string, array{schema_versions: list<int>, state_formats: list<string>}> $entries */
        $entries = $this->values['host_yjs_documents'] ?? [];
        $entry = $entries[$documentType] ?? null;

        return $this->strictProfile() && $entry !== null
            && in_array($schemaVersion, $entry['schema_versions'], true)
            && in_array($stateFormat, $entry['state_formats'], true);
    }

    /** The largest decoded Yjs update one append may carry. */
    public function updateBytes(): int
    {
        $value = $this->value(key: 'vaulter-collaboration.limits.update_bytes', default: 1048576);

        return is_numeric($value) && (int) $value > 0 ? (int) $value : 1048576;
    }

    /** The largest append request body, checked by its Content-Length before the body is read. */
    public function requestBytes(): int
    {
        $value = $this->value(key: 'vaulter-collaboration.limits.request_bytes', default: 2097152);

        return is_numeric($value) && (int) $value > 0 ? (int) $value : 2097152;
    }

    /** The largest checkpoint request body: a base64 state of max_state_bytes and request_bytes for the projection and the rest. */
    public function checkpointRequestBytes(): int
    {
        return 4 * intdiv($this->maxStateBytes() + 2, 3) + $this->requestBytes();
    }

    /** The uncheckpointed updates of a document generation that make it due for compaction. */
    public function compactionTriggerUpdates(): int
    {
        return $this->positive('vaulter-collaboration.compaction.trigger_updates', 500);
    }

    /** The bytes of uncheckpointed updates that make a document generation due for compaction. */
    public function compactionTriggerBytes(): int
    {
        return $this->positive('vaulter-collaboration.compaction.trigger_bytes', 1048576);
    }

    /** The age in seconds of the oldest uncheckpointed update that makes a document generation due for compaction. */
    public function compactionTriggerAge(): int
    {
        return $this->positive('vaulter-collaboration.compaction.trigger_age', 600);
    }

    /** The uncheckpointed updates of a strict-profile generation that make it due for compaction. */
    public function strictCompactionTriggerUpdates(): int
    {
        return $this->positive('vaulter-collaboration.compaction.strict_trigger_updates', 200);
    }

    /** The bytes of uncheckpointed updates of a strict-profile generation that make it due for compaction. */
    public function strictCompactionTriggerBytes(): int
    {
        return $this->positive('vaulter-collaboration.compaction.strict_trigger_bytes', 262144);
    }

    /** The idle age in seconds of a strict-profile generation's latest update that makes it due for compaction. */
    public function strictCompactionTriggerAge(): int
    {
        return $this->positive('vaulter-collaboration.compaction.strict_trigger_age', 60);
    }

    /** How many seconds a compaction lease keeps a document from other hubs. */
    public function compactionLeaseTtl(): int
    {
        return $this->positive('vaulter-collaboration.compaction.lease_ttl', 60);
    }

    /** How many seconds a restore, REST replace, content read or export waits for the hub to drain a pending document. */
    public function restoreDeadline(): int
    {
        return $this->positive('vaulter-collaboration.drain.restore_deadline', 10);
    }

    /** The cache store of the draining flag; null for the default store. */
    public function drainCacheStore(): ?string
    {
        $value = $this->value('vaulter-collaboration.drain.cache_store');

        return is_string($value) && $value !== '' ? $value : null;
    }

    /** The longest an append transaction lasts (seconds): a drain decides no earlier than this after it set the flag. */
    public function drainMaxAppendTx(): int
    {
        return $this->positive('vaulter-collaboration.drain.max_append_tx', 5);
    }

    #[Internal]
    public function receiptPruningEnabled(): bool
    {
        return $this->value('vaulter-collaboration.receipts.prune_enabled', false) === true;
    }

    /** Minimum age in days for checkpointed receipts of an active standard generation. */
    #[Internal]
    public function receiptRetentionDays(): int
    {
        return $this->positive('vaulter-collaboration.receipts.retention_days', 90);
    }

    /** Days the rows of a closed generation stay once no token or retry of it can arrive any more. */
    public function retiredGenerationDays(): int
    {
        $value = $this->value(key: 'vaulter-collaboration.retention.retired_generation_days', default: 7);

        return is_numeric($value) ? max((int) $value, 0) : 7;
    }

    /**
     * How long after it closed a generation's rows may go: the lifetime of the last token issued for it, the
     * hub's retry horizon, then the retention window. Until then a late retry still finds its receipt.
     */
    public function retiredGenerationGraceSeconds(): int
    {
        return $this->hubTokenTtl() + self::RETRY_HORIZON_SECONDS + $this->retiredGenerationDays() * 86400;
    }

    public function hubWebhookSecret(): ?SecretRef
    {
        return $this->webhookSecret;
    }

    /** The audience every room token names: the hub, nothing else. */
    public const string JWT_AUDIENCE = 'vaulter-collaboration-hub';

    /** The wire protocol of a room token: the binding protocol `yjs` at revision 2. */
    public const string JWT_PROTOCOL = 'yjs/2';

    /** The shortest HS256 key (bytes) of the key set, the previous ones included. */
    public const int MIN_JWT_KEY_BYTES = 32;

    /** The widest clock skew a room token's time claims tolerate (seconds). */
    public const int MAX_CLOCK_SKEW = 30;

    /**
     * The local key map `kid => secret` that signs and verifies room tokens; malformed entries are left out here and
     * reported by {@see self::hubJwtKeysViolation()}. The hub never gets it.
     *
     * @return array<string, SecretRef>
     */
    public function hubJwtKeys(): array
    {
        $keys = [];
        foreach ($this->jwtKeyEntries as $kid => $secret) {
            if ((string) $kid !== '' && $secret instanceof SecretRef && $secret->isPresent()) {
                $keys[(string) $kid] = $secret;
            }
        }

        return $keys;
    }

    /** The kid of the key that signs new and renewed room tokens. */
    public function hubJwtActiveKid(): ?string
    {
        $value = $this->value('vaulter-collaboration.hub.jwt_active_kid');

        return is_string($value) && $value !== '' ? $value : null;
    }

    /** The secret of the active kid, or null while the key set does not name it. */
    public function hubJwtSigningKey(): ?SecretRef
    {
        $kid = $this->hubJwtActiveKid();

        return $kid === null ? null : ($this->hubJwtKeys()[$kid] ?? null);
    }

    /** The exact `iss` of a room token: `hub.issuer`, else the configured `app.url` (never the request host). */
    public function hubIssuer(): ?string
    {
        foreach (['vaulter-collaboration.hub.issuer', 'app.url'] as $key) {
            $value = $key === 'app.url' ? $this->defaultIssuer : $this->value($key);
            if (is_string($value) && trim($value) !== '') {
                return $value;
            }
        }

        return null;
    }

    /** Whether any room-token key setting exists at all (a fully unset module is reported by the doctor and the invariant). */
    private function hasJwtKeySettings(): bool
    {
        return $this->jwtKeyEntries !== [] || $this->hubJwtActiveKid() !== null;
    }

    /**
     * Why the key set cannot sign and verify room tokens, or null when it can. A reason names no secret and no kid:
     * the set is nonempty, every entry has a nonempty kid and a string secret of at least 32 bytes, the active kid is
     * in the set and no key — old ones included — equals the webhook secret.
     */
    public function hubJwtKeysViolation(): ?string
    {
        $value = $this->jwtKeyEntries;
        if ($value === []) {
            return 'hub.jwt_keys is empty';
        }
        $webhook = $this->hubWebhookSecret();
        foreach ($value as $kid => $secret) {
            if ((string) $kid === '' || (string) $kid !== trim((string) $kid) || !$secret instanceof SecretRef) {
                return 'hub.jwt_keys has an entry without a clean kid or a string secret';
            }
            $revealed = $secret->reveal();
            if (strlen($revealed) < self::MIN_JWT_KEY_BYTES) {
                return 'hub.jwt_keys has a key shorter than '.self::MIN_JWT_KEY_BYTES.' bytes';
            }
            if ($webhook !== null && hash_equals($webhook->reveal(), $revealed)) {
                return 'hub.jwt_keys has a key equal to hub.webhook_secret';
            }
        }
        $active = $this->hubJwtActiveKid();
        if ($active === null || !array_key_exists($active, $value)) {
            return 'hub.jwt_active_kid does not name a key of hub.jwt_keys';
        }

        return null;
    }

    public function hubUrl(): ?string
    {
        $value = $this->value('vaulter-collaboration.hub.url');

        return is_string($value) && $value !== '' ? $value : null;
    }

    public function hubTimestampTolerance(): int
    {
        $value = $this->value(key: 'vaulter-collaboration.hub.timestamp_tolerance', default: 300);

        $seconds = is_numeric($value) ? (int) $value : 300;

        return max($seconds, 1);
    }

    /** How many seconds a strict-room writer ownership lease stays valid before takeover. */
    public function ownerLeaseTtl(): int
    {
        return $this->positive('vaulter-collaboration.hub.owner_lease_ttl', 15);
    }

    /** The longest a room token may live (seconds): bounds the exposure of a lost control message by it. */
    public const int MAX_TOKEN_TTL = 300;

    /** The control transports: Redis pub/sub, PostgreSQL NOTIFY, signed HTTP, or none. */
    public const array CONTROL_TRANSPORTS = ['redis', 'postgres', 'http', 'none'];

    /**
     * The lifetime of a room token. A hub renews it before it expires, and a renewal checks the rights again, so a
     * token that missed a revocation lives at most this long.
     *
     * @throws InvalidConfiguration outside 1..300 seconds
     */
    public function hubTokenTtl(): int
    {
        $value = $this->value(key: 'vaulter-collaboration.hub.token_ttl', default: self::MAX_TOKEN_TTL);
        $seconds = is_numeric($value) ? (int) $value : self::MAX_TOKEN_TTL;

        if ($seconds < 1 || $seconds > self::MAX_TOKEN_TTL) {
            throw InvalidConfiguration::forMessage('[Vaulter] vaulter-collaboration.hub.token_ttl must be between 1 and '.self::MAX_TOKEN_TTL.' seconds.');
        }

        return $seconds;
    }

    /**
     * The clock difference tolerated on the exp of a room token (seconds), by the backend here and by the hub.
     *
     * @throws InvalidConfiguration outside 0..30 seconds
     */
    public function hubClockSkew(): int
    {
        $value = $this->value(key: 'vaulter-collaboration.hub.clock_skew', default: 30);
        $seconds = is_numeric($value) ? (int) $value : 30;

        if ($seconds < 0 || $seconds > self::MAX_CLOCK_SKEW) {
            throw InvalidConfiguration::forMessage('[Vaulter] vaulter-collaboration.hub.clock_skew must be between 0 and '.self::MAX_CLOCK_SKEW.' seconds.');
        }

        return $seconds;
    }

    /**
     * How control messages reach the hubs: `redis`, `postgres`, `http` or `none`.
     *
     * @throws InvalidConfiguration for any other value
     */
    public function controlTransport(): string
    {
        $value = $this->value(key: 'vaulter-collaboration.control.transport', default: 'none');
        if (!is_string($value) || !in_array($value, self::CONTROL_TRANSPORTS, true)) {
            throw InvalidConfiguration::forMessage('[Vaulter] vaulter-collaboration.control.transport must be "redis", "postgres", "http" or "none".');
        }

        return $value;
    }

    /** The Redis connection the `redis` control transport publishes on. */
    public function controlRedisConnection(): string
    {
        $value = $this->value('vaulter-collaboration.control.redis.connection');

        return is_string($value) && $value !== '' ? $value : 'default';
    }

    /**
     * The management base URLs of the hubs the `http` control transport posts to (a list, or one comma-separated string).
     *
     * @return list<string>
     */
    public function controlHttpUrls(): array
    {
        $value = $this->value('vaulter-collaboration.control.http.urls', []);
        $urls = is_string($value) ? explode(',', $value) : (is_array($value) ? $value : []);

        return array_values(array_filter(
            array_map(static fn (mixed $url): string => is_string($url) ? rtrim(trim($url), '/') : '', $urls),
            static fn (string $url): bool => $url !== '',
        ));
    }

    /** How long one control POST may take (seconds). */
    public function controlHttpTimeout(): int
    {
        return $this->positive('vaulter-collaboration.control.http.timeout', 2);
    }

    /**
     * The room-token keys and the webhook secret are two different trust boundaries: the hub owns the webhook secret,
     * so a JWT key equal to it would let the hub sign any room token (mode rw, any user). A malformed key set — empty,
     * a short key, a missing active kid, a reused webhook secret — is refused at boot in EVERY environment, because
     * core's ConfigValidator only warns outside production and a copied dev value tends to reach production unchanged.
     * A module with no key settings at all is left to the doctor and the `collaboration.secrets` invariant.
     *
     * @throws InvalidConfiguration when the key set is malformed or reuses the webhook secret
     */
    public function assertDistinctHubSecrets(): void
    {
        $violation = $this->hasJwtKeySettings() ? $this->hubJwtKeysViolation() : null;

        if ($violation !== null) {
            throw InvalidConfiguration::forMessage(
                '[Vaulter] vaulter-collaboration.hub.jwt_keys is unusable: '.$violation.'. '
                .'Why: the hub holds the webhook secret, so a key equal to it could sign a room token for any user; a short key is brute-forceable. '
                .'Fix: set VAULTER_COLLAB_JWT_KEYS ("kid:secret", comma-separated, each secret at least 32 bytes and different from VAULTER_COLLAB_WEBHOOK_SECRET) and VAULTER_COLLAB_JWT_ACTIVE_KID to one of its kids.',
            );
        }
    }

    /** A positive integer setting; anything else reads as the default. */
    private function positive(string $key, int $default): int
    {
        $value = $this->value(key: $key, default: $default);

        return is_numeric($value) && (int) $value > 0 ? (int) $value : $default;
    }

    private function value(string $key, mixed $default = null): mixed
    {
        return Arr::get($this->values, substr($key, strlen('vaulter-collaboration.')), $default);
    }

    /**
     * Extracts sensitive hub secrets into {@see SecretRef} wrappers so raw strings never remain on `$this->values`.
     *
     * @param  array<array-key, mixed>                                                                $config
     * @return array{0: array<array-key, mixed>, 1: ?SecretRef, 2: array<int|string, SecretRef|null>}
     */
    private static function extractSecrets(array $config): array
    {
        $sanitized = $config;
        $rawWebhook = Arr::get($sanitized, 'hub.webhook_secret');
        $webhookSecret = match (true) {
            $rawWebhook instanceof SecretRef => $rawWebhook->isPresent() ? $rawWebhook : null,
            is_string($rawWebhook) && $rawWebhook !== '' => new SecretRef($rawWebhook),
            default => null,
        };

        $rawJwtKeys = Arr::get($sanitized, 'hub.jwt_keys');
        /** @var array<int|string, SecretRef|null> $entries */
        $entries = [];
        if (is_array($rawJwtKeys)) {
            foreach ($rawJwtKeys as $kid => $secret) {
                $entries[$kid] = match (true) {
                    $secret instanceof SecretRef => $secret,
                    is_string($secret) => new SecretRef($secret),
                    default => null,
                };
            }
        } elseif (is_string($rawJwtKeys)) {
            foreach (explode(',', $rawJwtKeys) as $pair) {
                if (trim($pair) === '') {
                    continue;
                }
                $parts = explode(':', trim($pair), 2);
                $kid = $parts[0];
                $entries[$kid] = array_key_exists($kid, $entries) || !isset($parts[1])
                    ? null
                    : new SecretRef($parts[1]);
            }
        }

        if (isset($sanitized['hub']) && is_array($sanitized['hub'])) {
            unset($sanitized['hub']['webhook_secret'], $sanitized['hub']['jwt_keys']);
        }

        return [$sanitized, $webhookSecret, $entries];
    }
}
