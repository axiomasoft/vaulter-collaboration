<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Illuminate\Contracts\Container\Container;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Str;
use LogicException;
use OpenTelemetry\API\Trace\Span;
use Packman\Attributes\Internal;
use Packman\Attributes\Spi;
use Packman\Attributes\SpiKind;
use stdClass;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Collaboration\Contracts\CommandSettlementReader;
use Vaulter\Collaboration\Contracts\HostUserResolver;
use Vaulter\Collaboration\Drain\DrainState;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Configuration\IdsOptions;
use Vaulter\Configuration\TenancyOptions;
use Vaulter\Contracts\Observability\TraceRecorder;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Access\CollaborationAccessPolicy;
use Vaulter\Documents\Data\Collaboration\CollaborationMode;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Documents\State\LockedDocumentState;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\Drive\Enums\DriveStatus;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Events\EventRecorder;
use Vaulter\Observability\OtlpOpenTelemetryTraceRecorder;
use Vaulter\Support\Identity;
use Vaulter\ValueObjects\Access\Actor;
use Vaulter\ValueObjects\Access\ActorRef;

/** Durable intents and business receipts. Node and document authority always precede the journal row lock. */
#[Spi(SpiKind::Call)]
final readonly class CommandJournal implements CommandSettlementReader
{
    private const int TARGET_LIMIT = 16;

    private CommandCandidates $candidates;

    #[Internal]
    public function __construct(
        private VaulterDatabase $db,
        private CollaborativeState $state,
        private LogTables $tables,
        private UpdateLog $updates,
        private RoomOwnership $rooms,
        private DrainState $draining,
        private EventRecorder $events,
        private CollaborationAccessPolicy $policy,
        private Container $container,
        private CollaborationOptions $options,
        private HubEvidenceReader $verifier,
        private ?TraceRecorder $tracer = null,
    ) {
        $this->candidates = new CommandCandidates($tables);
    }

    /**
     * When requested by the Office owner, keep stale approvals as terminal outcomes for status and replay.
     *
     * @param  array<string, mixed> $intent
     * @return array<string, mixed>
     */
    public function register(CommandActor $scope, string $key, string $proposal, string $digest, int $generation, int $schema, int $readPosition, array $intent, ?string $traceparent = null, bool $recordStaleIntent = false): array
    {
        if ($key === '' || strlen($key) > 255 || !mb_check_encoding($key, 'UTF-8') || !Str::isUuid($proposal) || preg_match('/\A[0-9a-f]{64}\z/', $digest) !== 1
            || $generation < 0 || $schema < 1 || $readPosition < 0) {
            throw new RoomWriteConflict('invalid_intent');
        }
        $fingerprint = hash('sha256', json_encode(self::canonical([$proposal, $digest, $generation, $schema, $readPosition, $intent]), JSON_THROW_ON_ERROR));
        $capturedTraceparent = $this->resolveTraceparent($traceparent);

        return $this->db->transaction(function () use ($scope, $key, $proposal, $digest, $generation, $schema, $readPosition, $intent, $fingerprint, $capturedTraceparent, $recordStaleIntent): array {
            $doc = $this->state->lock($scope->resourceId);
            $writable = $this->authorize($scope, $doc);
            $existing = $this->scope($scope)->where('command_id', $key)->lockForUpdate()->first();
            if ($existing !== null) {
                if (!self::matchesDocument($existing, $doc) || $this->fingerprint($existing) !== $fingerprint) {
                    throw new RoomWriteConflict('key_conflict');
                }

                return $this->replay($existing);
            }
            // Already registered commands remain readable during a managed disable.
            $this->draining->assertAccepting();
            if (!$writable) {
                throw PermissionDeniedException::forAbility(Ability::Edit->value);
            }
            $rejection = match (true) {
                $doc->generation !== $generation => 'generation_changed',
                $doc->schemaVersion !== $schema => 'schema_changed',
                default => null,
            };
            if ($rejection !== null && !$recordStaleIntent) {
                $this->rooms->assertGeneration($doc, $generation);
                throw new RoomWriteConflict($rejection);
            }
            if ($rejection === null) {
                if ($this->options->strictProfile() && $this->rooms->head($doc) === null) {
                    $this->rooms->selectProfile($doc, strict: true);
                }
                $head = $this->rooms->strictHead($doc);
                if ($head->headSeq < $readPosition) {
                    throw new RoomWriteConflict('projection_behind');
                }
            }
            $now = $this->tables->leaseClock();
            $id = (string) Str::uuid7();
            $this->table()->insert([
                'id' => $id,
                'tenant_id' => $scope->tenant,
                'project_scope' => $scope->project,
                'effective_subject' => $scope->subject,
                'resource_id' => Identity::key($scope->resourceId),
                'document_id' => Identity::key($doc->documentId),
                'command_id' => $key,
                'proposal_id' => $proposal,
                'proposal_digest' => $this->binary($digest),
                'fingerprint' => $this->binary($fingerprint),
                'generation' => $generation,
                'schema_version' => $schema,
                'read_position' => $readPosition,
                'intent' => json_encode([
                    'principal_type' => $scope->principal->type,
                    'principal_id' => $scope->principal->id,
                    'drive_id' => $scope->driveId,
                    'tenant' => $scope->tenant,
                    'traceparent' => $capturedTraceparent,
                ] + ($rejection === null ? ['operation' => (object) $intent] : []), JSON_THROW_ON_ERROR),
                'registered_at' => $this->tables->timestamp($now),
                'replay_until' => $this->tables->timestamp($now->copy()->addDay()),
            ] + ($rejection === null ? [] : [
                'state' => 'rejected',
                'rejection_code' => $rejection,
                'finalized_at' => $this->tables->timestamp($now),
            ]));

            $result = $this->result($this->row($id));
            $this->draining->assertAccepting();

            return $result;
        });
    }

    /**
     * Internal receipt lookup for a previously verified Office owner route.
     * Reads terminal metadata without resolving an actor or loading command content.
     *
     * @return array{state: string, receipt_id: ?string, rejection_code: ?string, generation: int, to_seq: ?int, finalized_at: string}|null
     */
    public function officeSettlement(
        string $tenant,
        string $project,
        string $subject,
        string $resource,
        string $document,
        int $generation,
        string $command,
        string $proposal,
        string $digest,
    ): ?array {
        $record = $this->officeCommand($tenant, $project, $subject, $resource, $document, $generation, $command, $proposal, $digest);

        return isset($record['finalized_at']) ? $record : null;
    }

    /**
     * Read one previously bound Office route without exposing intent, actor data or journal tables.
     *
     * @return array{state: 'running'}|array{state: string, receipt_id: ?string, rejection_code: ?string, generation: int, to_seq: ?int, finalized_at: string}|null
     */
    public function officeCommand(
        string $tenant,
        string $project,
        string $subject,
        string $resource,
        string $document,
        int $generation,
        string $command,
        string $proposal,
        string $digest,
    ): ?array {
        if (!$this->acceptsTenantKey($tenant)) {
            return null;
        }
        $row = $this->table()->useWritePdo()->where([
            'tenant_id' => $tenant,
            'project_scope' => $project,
            'effective_subject' => $subject,
            'resource_id' => $resource,
            'document_id' => $document,
            'generation' => $generation,
            'command_id' => $command,
            'proposal_id' => $proposal,
        ])->whereIn('state', ['running', 'committed', 'rejected'])
            ->first([
                'tenant_id', 'project_scope', 'effective_subject', 'resource_id', 'document_id',
                'command_id', 'proposal_id', 'state', 'receipt_id', 'rejection_code', 'generation',
                'to_seq', 'finalized_at', 'proposal_digest',
            ]);
        if ($row === null
            || Identity::stringify($row->tenant_id) !== $tenant
            || $row->project_scope !== $project
            || $row->effective_subject !== $subject
            || Identity::stringify($row->resource_id) !== $resource
            || Identity::stringify($row->document_id) !== $document
            || $row->command_id !== $command
            || $row->proposal_id !== $proposal) {
            return null;
        }
        $storedDigest = $row->proposal_digest ?? null;
        if (is_resource($storedDigest)) {
            $storedDigest = stream_get_contents($storedDigest);
        }
        if (!is_string($storedDigest) || !hash_equals($digest, bin2hex($storedDigest))) {
            return null;
        }
        if ($row->state === 'running') {
            return ['state' => 'running'];
        }
        if (!is_string($row->state) || ($row->receipt_id !== null && !is_string($row->receipt_id)) || ($row->rejection_code !== null && !is_string($row->rejection_code)) || !is_string($row->finalized_at)) {
            return null;
        }

        return [
            'state' => $row->state,
            'receipt_id' => $row->receipt_id,
            'rejection_code' => $row->rejection_code,
            'generation' => LogTables::int($row->generation),
            'to_seq' => $row->to_seq === null ? null : LogTables::int($row->to_seq),
            'finalized_at' => $row->finalized_at,
        ];
    }

    public function settlement(CommandActor $scope, string $key): ?array
    {
        return $this->db->transaction(function () use ($scope, $key): ?array {
            $doc = $this->state->lock($scope->resourceId);
            $this->authorize($scope, $doc);
            $row = $this->scope($scope)->where('command_id', $key)->whereIn('state', ['committed', 'rejected'])
                ->first(['tenant_id', 'resource_id', 'document_id', 'project_scope', 'effective_subject', 'command_id',
                    'state', 'generation', 'receipt_id', 'rejection_code', 'to_seq']);
            if ($row === null || !self::matchesDocument($row, $doc) || $row->project_scope !== $scope->project
                || $row->effective_subject !== $scope->subject || $row->command_id !== $key
                || !in_array($row->state, ['committed', 'rejected'], true)
                || ($row->receipt_id !== null && !is_string($row->receipt_id))
                || ($row->rejection_code !== null && !is_string($row->rejection_code))) {
                return null;
            }

            return [
                'document_id' => $doc->documentId,
                'command_id' => $key,
                'state' => $row->state,
                'generation' => LogTables::int($row->generation),
                'receipt_id' => $row->receipt_id,
                'rejection_code' => $row->rejection_code,
                'to_seq' => $row->to_seq === null ? null : LogTables::int($row->to_seq),
            ];
        });
    }

    /** @return array<string, mixed>|null */
    public function status(CommandActor $scope, string $key): ?array
    {
        return $this->db->transaction(function () use ($scope, $key): ?array {
            $doc = $this->state->lock($scope->resourceId);
            $this->authorize($scope, $doc);
            $row = $this->scope($scope)->where('command_id', $key)->first();

            if ($row === null || !self::matchesDocument($row, $doc)) {
                return null;
            }
            if ($row->state === 'committed' && is_string($row->receipt_id) && $row->receipt_id !== '') {
                return $this->result($row);
            }

            return $this->replay($row);
        });
    }

    /** @return array{document_id: string, evidence: array<array-key, mixed>, generation: int, to_seq: int|null, ...} */
    public function evidence(CommandActor $scope, string $receipt): array
    {
        if (!Str::isUuid($receipt)) {
            throw NodeNotFoundException::forId($scope->resourceId);
        }

        return $this->db->transaction(function () use ($scope, $receipt): array {
            $doc = $this->state->lock($scope->resourceId);
            $this->authorize($scope, $doc);
            $row = $this->scope($scope)->where('receipt_id', $receipt)->first();
            if ($row === null || !self::matchesDocument($row, $doc)) {
                throw NodeNotFoundException::forId($scope->resourceId);
            }
            if ($row->evidence === null || LogTables::time($row->evidence_expires_at, 'UTC')?->greaterThan($this->tables->leaseClock()) !== true) {
                throw new RoomWriteConflict('evidence_unavailable');
            }

            return $this->result($row) + ['document_id' => $doc->documentId, 'evidence' => self::json($row->evidence)];
        });
    }

    /** @return array{generation: int, position: int, text: string, textPassed: bool, marks: list<string>, marksPassed: bool}|null */
    public function verifyCurrent(CommandActor $scope, string $receipt): ?array
    {
        $proof = $this->evidence($scope, $receipt);
        $ranges = $proof['evidence']['ranges'] ?? null;
        $range = is_array($ranges) ? ($ranges[0] ?? null) : null;
        if (!is_array($range) || $proof['to_seq'] === null) {
            throw new RoomWriteConflict('evidence_unavailable');
        }
        $namedRange = array_filter($range, is_string(...), ARRAY_FILTER_USE_KEY);
        $result = $this->verifier->verify($proof['document_id'], $proof['generation'], $proof['to_seq'], $namedRange);
        if ($result !== null) {
            $this->db->transaction(function () use ($scope, $result): void {
                $doc = $this->state->lock($scope->resourceId);
                $this->authorize($scope, $doc);
                $this->rooms->assertGeneration($doc, $result['generation']);
            });
        }

        return $result;
    }

    /** @return array{generation: int, position: int}|null */
    public function receiptMarker(CommandActor $scope, string $receipt): ?array
    {
        if (!Str::isUuid($receipt)) {
            return null;
        }

        return $this->db->transaction(function () use ($scope, $receipt): ?array {
            $doc = $this->state->lock($scope->resourceId);
            $this->authorize($scope, $doc);
            $row = $this->scope($scope)->where('receipt_id', $receipt)->first();
            if ($row === null || !self::matchesDocument($row, $doc)) {
                return null;
            }

            return ['generation' => LogTables::int($row->generation), 'position' => LogTables::int($row->to_seq)];
        });
    }

    /**
     * Pair a projected snapshot's state version with its journal sequence under the document and head locks.
     *
     * @return array{generation: int, position: int}|null
     */
    public function projected(CommandActor $scope, int $generation, int $stateVersion): ?array
    {
        return $this->db->transaction(function () use ($scope, $generation, $stateVersion): ?array {
            $doc = $this->state->lock($scope->resourceId);
            if ($doc->writeMode !== 'journal') {
                return null;
            }
            $this->authorize($scope, $doc);
            $head = $this->rooms->head($doc);
            if ($head === null ? !$this->options->strictProfile() : $head->profile !== 'strict') {
                return null;
            }
            if ($doc->generation !== $generation) {
                throw new RoomWriteConflict('generation_changed');
            }
            if ($doc->stateVersion !== $stateVersion || $doc->pending !== null || ($head !== null && $head->headSeq !== $head->checkpointSeq)) {
                throw new RoomWriteConflict('projection_behind');
            }

            return ['generation' => $generation, 'position' => $head->checkpointSeq ?? 0];
        });
    }

    /** @return list<array{document: string, generation: int}> */
    #[Internal]
    public function targets(): array
    {
        $this->db->transaction(function (): void {
            $now = $this->tables->timestamp($this->tables->leaseClock());
            // Tombstones retain their fingerprint and receipt identity; expired evidence and finished intents can be cleared.
            $expired = $this->table()->where('evidence_expires_at', '<=', $now)->whereNull('redacted_at')
                ->orderBy('evidence_expires_at')->limit(100)->lockForUpdate()->pluck('id');
            if ($expired->isNotEmpty()) {
                $this->table()->whereIn('id', $expired)->update(['redacted_at' => $now, 'evidence' => null]);
            }
            $this->table()->where('state', 'running')->whereNull('document_id')->update([
                'state' => 'rejected', 'rejection_code' => 'resource_unavailable', 'finalized_at' => $now, 'intent' => null,
            ]);
        });

        $targets = [];
        do {
            $remaining = self::TARGET_LIMIT - count($targets);
            $page = $this->candidates->page($targets, $remaining);
            foreach ($page as $candidate) {
                if ($this->availableTarget($candidate['document'], $candidate['generation'])) {
                    $targets[] = $candidate;
                }
            }
            // Rejected groups leave the pending set, so another page can fill any slots they occupied.
        } while (count($targets) < self::TARGET_LIMIT && count($page) === $remaining);

        return $targets;
    }

    private function availableTarget(string $document, int $generation): bool
    {
        // Each target gets its own transaction so discovery never holds locks from multiple documents.
        return $this->db->transaction(function () use ($document, $generation): bool {
            $doc = $this->state->lockByDocumentId($document);
            $rejection = 'resource_unavailable';
            if ($doc !== null && !$doc->trashed && $doc->driveStatus === DriveStatus::Active) {
                if ($doc->generation === $generation) {
                    return true;
                }
                $rejection = 'generation_changed';
            }

            $commands = $this->tables->rows('collaboration_commands', $document, $generation)->where('state', 'running');
            $rows = (clone $commands)->orderBy('id')->lockForUpdate()->get(['id', 'intent']);
            $now = $this->tables->timestamp($this->tables->leaseClock());
            foreach ($rows as $row) {
                (clone $commands)->where('id', $row->id)->update([
                    'state' => 'rejected', 'rejection_code' => $rejection, 'finalized_at' => $now,
                    'intent' => self::redactOperation($row),
                ]);
            }

            return false;
        });
    }

    /** @return array<string, mixed>|null */
    #[Internal]
    public function next(LockedDocumentState $doc): ?array
    {
        $row = $this->candidates->first($doc);

        if ($row === null) {
            return null;
        }

        $intent = self::json($row->intent);
        $this->storedScope($row, $doc, $intent);

        return $this->result($row, $intent) + ['intent' => $intent['operation']];
    }

    /**
     * @param  list<UpdateEnvelope>    $updates
     * @param  array<array-key, mixed> $evidence
     * @return array<string, mixed>
     */
    #[Internal]
    public function settle(string $id, string $owner, int $fence, int $generation, int $base, string $fingerprint, array $updates, array $evidence, ?string $reject = null, ?string $protocol = null): array
    {
        $this->draining->assertAccepting();

        return $this->db->transaction(function () use ($id, $owner, $fence, $generation, $base, $fingerprint, $updates, $evidence, $reject, $protocol): array {
            $address = $this->row($id);
            $doc = $this->state->lock(Identity::stringify($address->resource_id));
            if ($protocol !== null && $this->rooms->protocol($doc) !== $protocol) {
                throw new RoomWriteConflict('unsupported_protocol');
            }
            $head = $this->rooms->head($doc);
            $row = $this->row($id, lock: true);
            if (!hash_equals($this->fingerprint($row), $fingerprint)
                || $doc->documentId !== Identity::stringify($row->document_id)) {
                throw new RoomWriteConflict('key_conflict');
            }
            $scope = $this->storedScope($row, $doc, self::json($row->intent));
            if ($row->state !== 'running') {
                $this->authorize($scope, $doc);
            }
            // Restore records a refusal for a command still being prepared. Its original delivery
            // can read that refusal, but a commit requires the document to remain in this generation.
            if ($row->state !== 'rejected') {
                $this->rooms->assertGeneration($doc, $generation);
            }
            if (LogTables::int($row->generation) !== $generation) {
                throw new RoomWriteConflict('generation_changed');
            }
            if ($row->state !== 'running') {
                return $this->replay($row);
            }
            $this->rooms->assertOwner($doc, $owner, $fence);
            if ($head?->headSeq !== $base || $base < LogTables::int($row->read_position)) {
                throw new RoomWriteConflict('base_moved');
            }
            try {
                if (!$this->authorize($scope, $doc)) {
                    $reject = 'edit_revoked';
                }
            } catch (NodeNotFoundException|PermissionDeniedException) {
                $reject = 'edit_revoked';
            }
            if ($doc->schemaVersion !== LogTables::int($row->schema_version)) {
                $reject = 'schema_changed';
            }
            $this->rooms->assertOwner($doc, $owner, $fence);
            $now = $this->tables->leaseClock();
            $terminal = [
                'owner_fence' => $fence, 'base_seq' => $base, 'finalized_at' => $this->tables->timestamp($now),
                'intent' => self::redactOperation($row),
            ];
            $rawCommandId = Identity::stringify($row->command_id);
            $commandId = mb_check_encoding($rawCommandId, 'UTF-8') ? $rawCommandId : null;
            if ($reject !== null) {
                $event = new CommandRejected($scope, $doc->documentId, $commandId, $reject, $generation, $id);
                $terminal += ['state' => 'rejected', 'rejection_code' => $reject];
            } else {
                $position = $base;
                foreach ($updates as $update) {
                    $position = $this->updates->writeLocked($doc, $head, $update, allowDuplicate: false, headSeq: $position)->seq;
                }
                $receipt = (string) Str::uuid7();
                $terminal += [
                    'state' => 'committed', 'receipt_id' => $receipt, 'to_seq' => $position,
                    'from_seq' => $position === $base ? null : $base + 1,
                    'evidence' => json_encode((object) $evidence, JSON_THROW_ON_ERROR),
                    'evidence_expires_at' => $this->tables->timestamp($now->copy()->addDay()),
                ];
                $event = new CommandCommitted($scope, $doc->documentId, $receipt, $generation, $position, $commandId);
            }
            $this->table()->where('id', $id)->where('state', 'running')->update($terminal);
            $record = fn () => $this->events->record($event);
            $tracer = $this->tracer ?? ($this->container->bound(TraceRecorder::class) ? $this->container->make(TraceRecorder::class) : null);
            $storedTraceparent = self::storedTraceparent($row);
            if ($tracer instanceof OtlpOpenTelemetryTraceRecorder && $tracer->currentTraceparent() === null && $storedTraceparent !== null) {
                $tracer->withTraceparent($storedTraceparent, $record);
            } else {
                $record();
            }
            $this->draining->assertAccepting();

            return $this->result($this->row($id));
        });
    }

    private function authorize(CommandActor $scope, LockedDocumentState $doc): bool
    {
        if (($scope->tenant === null && $this->container->make(TenancyOptions::class)->enabled)
            || $scope->tenant !== $doc->tenantId || $scope->driveId !== $doc->driveId || $scope->resourceId !== $doc->nodeId) {
            throw NodeNotFoundException::forId($scope->resourceId);
        }
        $user = $this->container->make(HostUserResolver::class)->find($scope->principal);
        if ($user === null) {
            throw NodeNotFoundException::forId($scope->resourceId);
        }
        $actor = Actor::user($user);
        if ($actor->ref()->type !== $scope->principal->type
            || Identity::stringify($actor->ref()->id) !== Identity::stringify($scope->principal->id)) {
            throw NodeNotFoundException::forId($scope->resourceId);
        }
        $result = $this->policy->evaluateReference($actor, $scope->driveId, $scope->resourceId, $scope->tenant, $scope->project);

        return $result->grant->mode === CollaborationMode::Write;
    }

    /** @param array<array-key, mixed> $intent */
    private function storedScope(stdClass $row, LockedDocumentState $doc, array $intent): CommandActor
    {
        $type = $intent['principal_type'] ?? null;
        $id = Identity::key($intent['principal_id'] ?? null);
        $tenant = $intent['tenant'] ?? null;
        $drive = $intent['drive_id'] ?? null;
        $project = $row->project_scope;
        $subject = $row->effective_subject;
        if (!is_string($type) || $id === null || !array_key_exists('tenant', $intent)
            || $tenant !== $doc->tenantId || $drive !== $doc->driveId
            || !self::matchesDocument($row, $doc)
            || !is_string($project) || !is_string($subject)) {
            throw new LogicException('Invalid stored collaboration command scope.');
        }

        return new CommandActor(new ActorRef($type, $id), $tenant, $project, $subject, $drive, Identity::stringify($row->resource_id));
    }

    private static function matchesDocument(stdClass $row, LockedDocumentState $doc): bool
    {
        // SQL collations and numeric casts can equate different opaque host keys.
        $tenant = is_int($row->tenant_id) ? (string) $row->tenant_id : $row->tenant_id;

        return $tenant === $doc->tenantId
            && Identity::stringify($row->resource_id) === $doc->nodeId
            && Identity::stringify($row->document_id) === $doc->documentId;
    }

    private static function redactOperation(stdClass $row): string
    {
        $identity = self::json($row->intent);
        unset($identity['operation']);

        return json_encode($identity, JSON_THROW_ON_ERROR);
    }

    private function acceptsTenantKey(string $tenant): bool
    {
        if (trim($tenant) === '' || strlen($tenant) > 64) {
            return false;
        }
        $kind = $this->container->make(IdsOptions::class)->hostKeys;
        if ($kind === 'bigint') {
            $max = in_array($this->db->connection()->getDriverName(), ['mysql', 'mariadb'], true)
                ? '18446744073709551615' : '9223372036854775807';

            return preg_match('/\A(?:0|[1-9][0-9]*)\z/', $tenant) === 1
                && (strlen($tenant) < strlen($max) || (strlen($tenant) === strlen($max) && strcmp($tenant, $max) <= 0));
        }

        return match ($kind) {
            'uuid' => Str::isUuid($tenant),
            'ulid' => Str::isUlid($tenant),
            default => true,
        };
    }

    private function table(): Builder
    {
        return $this->tables->table('collaboration_commands');
    }

    private function scope(CommandActor $scope): Builder
    {
        return $this->table()->where([
            'tenant_id' => $scope->tenant, 'project_scope' => $scope->project, 'effective_subject' => $scope->subject,
            'resource_id' => Identity::key($scope->resourceId),
        ]);
    }

    private function row(string $id, bool $lock = false): stdClass
    {
        $query = $this->table()->where('id', $id);

        return ($lock ? $query->lockForUpdate() : $query)->first() ?? throw new RoomWriteConflict('unknown_command');
    }

    /** @return array<string, mixed> */
    private function replay(stdClass $row): array
    {
        if (LogTables::time($row->replay_until, 'UTC')?->greaterThan($this->tables->leaseClock()) !== true) {
            throw new RoomWriteConflict('key_expired');
        }

        return $this->result($row);
    }

    /**
     * @param array<array-key, mixed>|null $intent
     * @return array{
     *     id: mixed,
     *     command_id: mixed,
     *     fingerprint: string,
     *     generation: int,
     *     schema_version: int,
     *     state: mixed,
     *     receipt_id: mixed,
     *     rejection_code: mixed,
     *     base_seq: int|null,
     *     from_seq: int|null,
     *     to_seq: int|null,
     *     traceparent: string|null,
     * }
     */
    private function result(stdClass $row, ?array $intent = null): array
    {
        return [
            'id' => $row->id, 'command_id' => $row->command_id, 'fingerprint' => $this->fingerprint($row),
            'generation' => LogTables::int($row->generation), 'schema_version' => LogTables::int($row->schema_version),
            'state' => $row->state, 'receipt_id' => $row->receipt_id, 'rejection_code' => $row->rejection_code,
            'base_seq' => $row->base_seq === null ? null : LogTables::int($row->base_seq),
            'from_seq' => $row->from_seq === null ? null : LogTables::int($row->from_seq),
            'to_seq' => $row->to_seq === null ? null : LogTables::int($row->to_seq),
            'traceparent' => self::storedTraceparent($row, $intent),
        ];
    }

    private function resolveTraceparent(?string $explicit): ?string
    {
        if ($explicit !== null) {
            return self::validTraceparent($explicit);
        }

        $tracer = $this->tracer ?? ($this->container->bound(TraceRecorder::class) ? $this->container->make(TraceRecorder::class) : null);
        if ($tracer instanceof OtlpOpenTelemetryTraceRecorder) {
            $traceparent = $tracer->currentTraceparent();
            if ($traceparent !== null) {
                return $traceparent;
            }
        }

        if (class_exists(Span::class)) {
            $context = Span::getCurrent()->getContext();
            if ($context->isValid()) {
                return OtlpOpenTelemetryTraceRecorder::formatTraceparent(
                    $context->getTraceId(),
                    $context->getSpanId(),
                    $context->isSampled(),
                );
            }
        }

        return null;
    }

    /** @param array<array-key, mixed>|null $intent */
    private static function storedTraceparent(stdClass $row, ?array $intent = null): ?string
    {
        if ($intent === null) {
            if ($row->intent === null) {
                return null;
            }
            $intent = self::json($row->intent);
        }

        return self::validTraceparent($intent['traceparent'] ?? null);
    }

    private static function validTraceparent(mixed $raw): ?string
    {
        return is_string($raw) && OtlpOpenTelemetryTraceRecorder::parseTraceparent($raw) !== null
            ? strtolower(trim($raw))
            : null;
    }

    private function binary(string $hex): string
    {
        if ($this->db->connection()->getDriverName() === 'pgsql') {
            return '\\x'.$hex;
        }
        $binary = hex2bin($hex);

        return $binary !== false ? $binary : throw new LogicException('Invalid collaboration command digest.');
    }

    private function fingerprint(stdClass $row): string
    {
        if (is_resource($row->fingerprint)) {
            $row->fingerprint = stream_get_contents($row->fingerprint);
        }

        return bin2hex(Identity::stringify($row->fingerprint));
    }

    /** @return array<array-key, mixed> */
    private static function json(mixed $json): array
    {
        $decoded = json_decode(Identity::stringify($json), true, flags: JSON_THROW_ON_ERROR);

        return is_array($decoded) ? $decoded : throw new LogicException('Invalid stored collaboration command JSON.');
    }

    private static function canonical(mixed $value): mixed
    {
        if (!is_array($value)) {
            return $value;
        }
        if (!array_is_list($value)) {
            ksort($value, SORT_STRING);
        }

        return array_map(self::canonical(...), $value);
    }
}
