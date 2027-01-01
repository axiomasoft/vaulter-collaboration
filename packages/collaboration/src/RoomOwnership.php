<?php

declare(strict_types=1);

namespace Vaulter\Collaboration;

use Illuminate\Contracts\Events\Dispatcher;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Carbon;
use Illuminate\Support\Str;
use LogicException;
use Packman\Attributes\Internal;
use Packman\Attributes\Spi;
use Packman\Attributes\SpiKind;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Collaboration\Exceptions\CollaborationEpochMismatchException;
use Vaulter\Collaboration\Persistence\Head;
use Vaulter\Collaboration\Persistence\LogTables;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\Revocation\OwnerLeaseChanged;
use Vaulter\Configuration\IdsOptions;
use Vaulter\Configuration\TenancyOptions;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Contracts\CollaborationProtocolDriver;
use Vaulter\Documents\Contracts\SupportsCollaboration;
use Vaulter\Documents\Data\Collaboration\CollaborationMode;
use Vaulter\Documents\Exceptions\CollaborationUnavailableException;
use Vaulter\Documents\State\CollaborationStateBinding;
use Vaulter\Documents\State\LockedDocumentState;
use Vaulter\Documents\Types\DocumentTypeRegistry;
use Vaulter\Drive\Enums\DriveStatus;
use Vaulter\Kernel;
use Vaulter\Support\Identity;

/** Checks generation ownership and resolves the journal protocol from the locked document's registered driver. */
#[Spi(SpiKind::Call)]
final readonly class RoomOwnership
{
    /** Maximum historical client IDs accepted per room ownership acquire call. */
    #[Internal]
    public const int MAX_HISTORICAL_CLIENT_IDS = 10_000;

    /** Rows per multi-row insertOrIgnore batch while holding the room lock. */
    private const int HISTORICAL_INSERT_CHUNK_SIZE = 500;

    /** Maximum random client-ID collision retries when binding a browser session. */
    #[Internal]
    public const int MAX_BROWSER_BIND_ATTEMPTS = 64;

    #[Internal]
    public function __construct(
        private DocumentTypeRegistry $types,
        private Kernel $kernel,
        private LogTables $log,
        private VaulterDatabase $database,
        private Dispatcher $events,
        private CollaborationOptions $config,
    ) {}

    /** Select a profile when the new generation first obtains a head under the document lock. */
    #[Internal]
    public function selectProfile(LockedDocumentState $document, bool $strict, ?string $nativeProtocol = null): Head
    {
        $head = $this->head($document);
        if ($head !== null) {
            return $head;
        }
        $protocol = $this->protocol($document);
        $profile = $strict && $this->supportsTenant($document->tenantId) && ($protocol === 'yjs/2' || $protocol === $nativeProtocol)
            && $document->writeMode === 'journal' ? 'strict' : 'standard';
        $now = $this->log->leaseClock();
        $this->log->table('collaboration_heads')->insert([
            'document_id' => Identity::key($document->documentId),
            'generation' => $document->generation,
            'protocol' => $protocol,
            'profile' => $profile,
            'head_seq' => 0,
            'checkpoint_seq' => 0,
            'checkpoint_version' => $document->stateVersion,
            'created_at' => $now,
            'updated_at' => $now,
        ]);

        return $this->head($document) ?? throw new LogicException('The collaboration head was not created.');
    }

    #[Internal]
    public function head(LockedDocumentState $document): ?Head
    {
        $head = $this->log->lockHead($document->documentId, $document->generation);
        if ($head?->retiredAt !== null) {
            throw new CollaborationEpochMismatchException(expected: $document->generation, actual: $document->generation);
        }
        if ($head !== null && $head->protocol !== $this->protocol($document)) {
            throw new CollaborationUnavailableException('unsupported_binding', $document->type);
        }

        return $head;
    }

    #[Internal]
    public function acquire(LockedDocumentState $document, string $ownerId): Head
    {
        $head = $this->strictHead($document);
        $now = $this->log->leaseClock();
        if ($head->ownerExpiresAt?->greaterThan($now) === true) {
            if ($head->ownerId !== $ownerId) {
                throw new RoomWriteConflict('owner_busy');
            }

            return $head;
        }

        $newHead = $this->setOwner($document, $ownerId, $head->ownerFence + 1, $now->addSeconds($this->config->ownerLeaseTtl()));
        if ($head->ownerFence > 0) {
            $event = new OwnerLeaseChanged($this->config->room($document->driveId, $document->nodeId, $document->generation), $head->ownerFence);
            $this->database->afterCommit(function () use ($event): void {
                $this->events->dispatch($event);
            });
        }

        return $newHead;
    }

    #[Internal]
    public function renew(LockedDocumentState $document, string $ownerId, int $fence): Head
    {
        $this->assertOwner($document, $ownerId, $fence);

        return $this->setOwner($document, $ownerId, $fence, $this->log->leaseClock()->addSeconds($this->config->ownerLeaseTtl()));
    }

    #[Internal]
    public function release(LockedDocumentState $document, string $ownerId, int $fence): void
    {
        $head = $this->assertOwner($document, $ownerId, $fence);
        $this->setOwner($document, null, $fence, null);
        if ($head->checkpointSeq < $head->headSeq) {
            $this->log->rows('collaboration_heads', $document->documentId, $document->generation)->update([
                'drain_requested_at' => $this->log->leaseClock(),
            ]);
        }
    }

    #[Internal]
    public function assertOwner(LockedDocumentState $document, string $ownerId, int $fence): Head
    {
        $head = $this->strictHead($document);
        if ($fence < 1 || $head->ownerFence !== $fence || $head->ownerId !== $ownerId
            || $head->ownerExpiresAt?->greaterThan($this->log->leaseClock()) !== true) {
            throw new RoomWriteConflict('stale_owner');
        }

        return $head;
    }

    /** Verify the caller holds an active strict-profile journal lease before branch recovery. */
    #[Internal]
    public function assertStrictRecovery(LockedDocumentState $document, string $ownerId, int $fence): Head
    {
        $head = $this->assertOwner($document, $ownerId, $fence);
        if ($head->profile !== 'strict') {
            throw new RoomWriteConflict('strict_profile_required');
        }
        if ($head->protocol !== 'yjs/2') {
            throw new RoomWriteConflict('unsupported_binding');
        }

        return $head;
    }

    #[Internal]
    public function strictHead(LockedDocumentState $document): Head
    {
        $head = $this->head($document);
        if ($head === null || $head->profile !== 'strict' || $document->writeMode !== 'journal'
            || $document->trashed || $document->driveStatus !== DriveStatus::Active) {
            throw new RoomWriteConflict('strict_profile_required');
        }

        return $head;
    }

    /** Allocate once per browser document, retaining the binding across token renewals and process handoff. */
    #[Internal]
    public function bindBrowser(LockedDocumentState $document, int|string|null $tenant, string $subject, string $session): int
    {
        $this->assertDocumentTenant($document, $tenant);
        $this->strictHead($document);
        $row = $this->clientIds($document)->where('session_id', $session)->first(['client_id', 'tenant_id', 'effective_subject', 'writer_kind']);
        if ($row !== null) {
            if ($row->writer_kind !== 'browser' || !$this->tenantMatches($row->tenant_id, $tenant) || $row->effective_subject !== $subject) {
                throw new RoomWriteConflict('client_id_conflict');
            }

            return LogTables::int($row->client_id);
        }
        $id = null;
        for ($attempt = 0; $attempt < self::MAX_BROWSER_BIND_ATTEMPTS; $attempt++) {
            $candidate = random_int(0x80000000, 0xFFFFFFFF);
            if (!$this->clientIds($document)->where('client_id', $candidate)->exists()) {
                $id = $candidate;

                break;
            }
        }
        if ($id === null) {
            throw new RoomWriteConflict('client_ids_exhausted');
        }
        $this->insertClientId($document, $id, $tenant, 'browser', $subject, $session);

        return $id;
    }

    #[Internal]
    public function assertBrowser(LockedDocumentState $document, int|string|null $tenant, string $subject, string $session, int $id): void
    {
        $this->assertDocumentTenant($document, $tenant);
        $row = $id >= 0x80000000
            ? $this->clientIds($document)->where([
                'tenant_id' => $this->tenantKey($tenant), 'effective_subject' => $subject, 'session_id' => $session, 'client_id' => $id, 'writer_kind' => 'browser',
            ])->first(['tenant_id', 'effective_subject'])
            : null;
        if ($row === null || !$this->tenantMatches($row->tenant_id, $tenant) || $row->effective_subject !== $subject) {
            throw new RoomWriteConflict('client_id_conflict');
        }
    }

    /** @param list<int> $historical */
    #[Internal]
    public function allocateServer(LockedDocumentState $document, int|string|null $tenant, string $owner, array $historical): int
    {
        $this->assertDocumentTenant($document, $tenant);
        $existing = $this->clientIds($document)->where(['writer_kind' => 'server', 'session_id' => $owner])
            ->first(['client_id', 'tenant_id']);
        if ($existing !== null && !$this->tenantMatches($existing->tenant_id, $tenant)) {
            throw new RoomWriteConflict('client_id_conflict');
        }
        $this->insertHistoricalClientIds($document, $tenant, $historical);
        if ($existing !== null) {
            return LogTables::int($existing->client_id);
        }
        $id = LogTables::int($this->clientIds($document)->where('writer_kind', 'server')->max('client_id') ?? 0);
        do {
            if (++$id >= 0x80000000) {
                throw new RoomWriteConflict('client_ids_exhausted');
            }
        } while ($this->clientIds($document)->where('client_id', $id)->exists());
        $this->insertClientId($document, $id, $tenant, 'server', $owner, $owner);

        return $id;
    }

    private function clientIds(LockedDocumentState $document): Builder
    {
        return $this->log->rows('collaboration_client_ids', $document->documentId, $document->generation);
    }

    /** @param list<int> $historical */
    private function insertHistoricalClientIds(LockedDocumentState $document, int|string|null $tenant, array $historical): void
    {
        if ($historical === []) {
            return;
        }
        $documentKey = Identity::key($document->documentId);
        $tenantKey = $this->tenantKey($tenant);
        $table = $this->log->table('collaboration_client_ids');
        foreach (array_chunk(array_values(array_unique($historical)), self::HISTORICAL_INSERT_CHUNK_SIZE) as $chunk) {
            $rows = [];
            foreach ($chunk as $id) {
                $rows[] = [
                    'document_id' => $documentKey,
                    'generation' => $document->generation,
                    'client_id' => $id,
                    'tenant_id' => $tenantKey,
                    'writer_kind' => 'historical',
                    'effective_subject' => null,
                    'session_id' => null,
                ];
            }
            $table->insertOrIgnore($rows);
        }
    }

    private function insertClientId(LockedDocumentState $document, int $id, int|string|null $tenant, string $kind, ?string $subject, ?string $session): void
    {
        $table = $this->log->table('collaboration_client_ids');
        $row = [
            'document_id' => Identity::key($document->documentId),
            'generation' => $document->generation,
            'client_id' => $id,
            'tenant_id' => $this->tenantKey($tenant),
            'writer_kind' => $kind,
            'effective_subject' => $subject,
            'session_id' => $session,
        ];
        if ($kind === 'historical') {
            $table->insertOrIgnore($row);
        } else {
            $table->insert($row);
        }
    }

    private function assertDocumentTenant(LockedDocumentState $document, int|string|null $tenant): void
    {
        if (!$this->tenantMatches($document->tenantId, $tenant)) {
            throw new RoomWriteConflict('client_id_conflict');
        }
    }

    private function tenantKey(int|string|null $tenant): ?string
    {
        $key = $tenant === null ? null : (string) $tenant;
        if (!$this->supportsTenant($key)) {
            throw new RoomWriteConflict('client_id_conflict');
        }

        return $key;
    }

    private function supportsTenant(?string $tenant): bool
    {
        if ($tenant === null) {
            return !app(TenancyOptions::class)->enabled;
        }
        $kind = app(IdsOptions::class)->hostKeys;
        if ($kind === 'bigint') {
            $max = in_array($this->database->connection()->getDriverName(), ['mysql', 'mariadb'], true)
                ? '18446744073709551615' : '9223372036854775807';

            return preg_match('/\A(?:0|[1-9][0-9]*)\z/', $tenant) === 1
                && (strlen($tenant) < strlen($max) || (strlen($tenant) === strlen($max) && strcmp($tenant, $max) <= 0));
        }

        return match ($kind) {
            'uuid' => Str::isUuid($tenant),
            'ulid' => Str::isUlid($tenant),
            'string' => trim($tenant) !== '' && strlen($tenant) <= 64,
        };
    }

    private function tenantMatches(mixed $stored, int|string|null $tenant): bool
    {
        $expected = $this->tenantKey($tenant);
        if ($stored === null) {
            return $expected === null;
        }

        return $expected !== null && Identity::stringify($stored) === $expected;
    }

    private function setOwner(LockedDocumentState $document, ?string $owner, int $fence, ?Carbon $expires): Head
    {
        $this->log->rows('collaboration_heads', $document->documentId, $document->generation)->update([
            'owner_id' => $owner,
            'owner_fence' => $fence,
            'owner_expires_at' => $expires === null ? null : $this->log->timestamp($expires),
        ]);

        return $this->strictHead($document);
    }

    public function assertGeneration(LockedDocumentState $document, int $generation): void
    {
        if ($generation !== $document->generation) {
            throw new CollaborationEpochMismatchException(expected: $generation, actual: $document->generation);
        }
    }

    public function protocol(LockedDocumentState $document): string
    {
        $binding = $document->binding;
        $type = $this->types->find($document->type);
        if (!$type instanceof SupportsCollaboration || $binding === null
            || $type->collaborationProtocol() !== $binding->protocol
            || !CollaborationStateBinding::acceptsFormat($binding->protocol, $type->collaborationStateFormat(), $binding->stateFormat)) {
            throw new CollaborationUnavailableException('unsupported_binding', $document->type);
        }
        $driver = $this->registeredDriver($binding->protocol);
        if ($driver === null
            || !$driver->supportsState($document->type, $binding->stateFormat, $binding->schemaVersion, $document->collabStateSize !== null, CollaborationMode::Read)) {
            throw new CollaborationUnavailableException('unsupported_binding', $document->type);
        }
        $protocol = $driver->version();
        if (!str_starts_with($protocol, $binding->protocol.'/') || !self::isProtocolVersion($protocol)) {
            throw new CollaborationUnavailableException('unsupported_binding', $document->type);
        }

        return $protocol;
    }

    #[Internal]
    public function registeredDriver(string $protocol): ?CollaborationProtocolDriver
    {
        $extensions = $this->kernel->extensions();
        if (!in_array($protocol, $extensions->handlerKeys(CollaborationProtocolDriver::class), true)) {
            return null;
        }
        $driver = $extensions->handler(CollaborationProtocolDriver::class, $protocol);

        return $driver->protocol() === $protocol ? $driver : null;
    }

    #[Internal]
    public static function isProtocolVersion(string $protocol): bool
    {
        return strlen($protocol) <= 64 && preg_match('/\A[a-z][a-z0-9-]*\/[1-9][0-9]*\z/', $protocol) === 1;
    }
}
