<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Closure;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Carbon;
use LogicException;
use Packman\Attributes\Internal;
use Packman\Attributes\Spi;
use Packman\Attributes\SpiKind;
use RuntimeException;
use Vaulter\Collaboration\Drain\DrainState;
use Vaulter\Collaboration\Exceptions\CollaborationDrainingException;
use Vaulter\Collaboration\Exceptions\CollaborationEpochMismatchException;
use Vaulter\Collaboration\Exceptions\CollaborationSeedConflictException;
use Vaulter\Collaboration\Exceptions\CollaborationUpdateMismatchException;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Configuration\DatabaseOptions;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Documents\State\LockedDocumentState;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\Drive\Enums\DriveStatus;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Support\Identity;

/**
 * The update log of a document generation. An append reads the draining flag first ({@see DrainState},
 * Refused while a managed disable drains the log), then takes the documents' lock order through
 * CollaborativeState::lock() (T → N → D), then the head row of the generation FOR UPDATE (created on the first
 * append under the same locks); it fences the generation, answers a known update id from its receipt, and otherwise
 * writes the update, its receipt, the new head and the documents' pending marker in one transaction, which reads the
 * flag once more before it commits. The caller builds the ack from the result, after the commit.
 *
 * The log is written only here, and v_documents never: the marker goes through the documents state contract.
 */
#[Spi(SpiKind::Call)]
final readonly class UpdateLog
{
    #[Internal]
    public function __construct(
        private VaulterDatabase $database,
        private DatabaseOptions $tables,
        private CollaborativeState $state,
        private DrainState $draining,
        private RoomOwnership $rooms,
    ) {}

    /**
     * @param (Closure(LockedDocumentState): void)|null $authorize
     *                                                             User-facing adapters authorize against the locked document here on every attempt, including receipt replay.
     *
     * @throws CollaborationDrainingException       a managed disable drains the log; nothing was written
     * @throws NodeNotFoundException                the node is gone or in the trash, or its drive is being deleted
     * @throws PermissionDeniedException            its drive was archived after the room was opened
     * @throws CollaborationEpochMismatchException  the generation is not the document's current one, or it was retired
     * @throws CollaborationUpdateMismatchException the hash is wrong, the id conflicts, or it is outside the replay window
     * @throws CollaborationSeedConflictException   a seed over a log that is no longer empty, or over newer JSON
     */
    public function append(int|string $nodeId, UpdateEnvelope $update, ?Closure $authorize = null): AppendResult
    {
        return $this->appendTransaction($nodeId, $update, $authorize);
    }

    /** @param Closure(LockedDocumentState): void $authorize */
    #[Internal]
    public function appendFenced(int|string $nodeId, UpdateEnvelope $update, string $owner, int $fence, int $baseSeq, Closure $authorize, bool $receiptOnly = false): AppendResult
    {
        return $this->appendTransaction($nodeId, $update, $authorize, $owner, $fence, $baseSeq, $receiptOnly);
    }

    /** @param (Closure(LockedDocumentState): void)|null $authorize */
    private function appendTransaction(
        int|string $nodeId, UpdateEnvelope $update, ?Closure $authorize, ?string $owner = null, int $fence = 0, ?int $baseSeq = null, bool $receiptOnly = false,
    ): AppendResult {
        // Before any lock, and again before the commit (below): a draining log takes no lock at all.
        $this->draining->assertAccepting();
        $this->checkedHash($update);

        return $this->database->transaction(function () use ($nodeId, $update, $authorize, $owner, $fence, $baseSeq, $receiptOnly): AppendResult {
            $locked = $this->state->lock($nodeId);
            $authorize?->__invoke($locked);
            if ($locked->trashed) {
                throw NodeNotFoundException::forId($nodeId);
            }
            $this->rooms->assertGeneration($locked, $update->generation);
            $head = $owner === null
                ? $this->rooms->selectProfile($locked, strict: false)
                : $this->rooms->assertOwner($locked, $owner, $fence);
            if ($owner === null && $head->profile === 'strict') {
                throw new RoomWriteConflict(RoomConflictReason::StrictProfileRequired);
            }

            return $this->writeLocked($locked, $head, $update, $baseSeq, receiptOnly: $receiptOnly);
        });
    }

    /** @return int current head sequence for a locked document */
    #[Internal]
    public function currentHeadSeq(LockedDocumentState $locked): int
    {
        return $this->rooms->head($locked)->headSeq ?? 0;
    }

    /**
     * Write one physical update in the caller's transaction, with the document and head already locked and authorized.
     * A command supplies its allocated sequence and disallows receipt replay inside the new command's interval.
     */
    #[Internal]
    public function writeLocked(LockedDocumentState $locked, Head $head, UpdateEnvelope $update, ?int $baseSeq = null, bool $allowDuplicate = true, bool $receiptOnly = false, ?int $headSeq = null): AppendResult
    {
        $this->rooms->assertGeneration($locked, $update->generation);
        $headSeq ??= $head->headSeq;
        $sha256 = $this->checkedHash($update);
        $receipt = $this->findReceipt($locked->documentId, $update->generation, $update->updateId, lock: true);
        if ($receipt instanceof Receipt) {
            if (!$allowDuplicate || !hash_equals($receipt->sha256, $sha256)) {
                throw CollaborationUpdateMismatchException::receipt($update->updateId);
            }

            return new AppendResult($locked->documentId, $update->generation, $update->updateId, $receipt->seq, $receipt->sha256, duplicate: true);
        }
        if ($receiptOnly) {
            throw new RoomWriteConflict(RoomConflictReason::ClientIdConflict);
        }
        ReceiptRetention::assertFresh($head, $update->updateId);
        if ($baseSeq !== null && $baseSeq !== $headSeq) {
            throw new RoomWriteConflict(RoomConflictReason::BaseMoved, $baseSeq < $headSeq ? $this->read($locked, $baseSeq) : null);
        }
        $this->assertDriveWritable($locked);
        if ($headSeq === 0 && $locked->collabStateSize === null && $update->seedStateVersion === null) {
            throw new CollaborationSeedConflictException($locked->nodeId);
        }
        if ($update->seedStateVersion !== null) {
            $this->assertSeedable($locked, $headSeq, $update->seedStateVersion);
        }
        if ($headSeq >= 9007199254740991) {
            throw new RoomWriteConflict(RoomConflictReason::JournalFull);
        }
        $seq = $headSeq + 1;
        $now = Carbon::now();
        $key = ['document_id' => Identity::key($locked->documentId), 'generation' => $update->generation];
        $raw = $this->database->driver() === 'pgsql';
        $size = strlen($update->payload);
        $payload = $raw ? $this->binary($update->payload) : base64_encode($update->payload);
        try {
            $this->table('collaboration_updates')->insert($key + [
                'seq' => $seq,
                'update_id' => $update->updateId,
                'payload' => $payload,
                'payload_raw' => $raw,
                'sha256' => $sha256,
                'created_at' => $now,
            ]);
        } finally {
            if (is_resource($payload)) {
                fclose($payload);
            }
        }
        $this->table('collaboration_receipts')->insert($key + [
            'update_id' => $update->updateId,
            'seq' => $seq,
            'sha256' => $sha256,
            'committed_at' => $now,
        ]);
        $connection = $this->database->connection();
        $heads = $connection->getQueryGrammar()->wrapTable($this->tables->table('collaboration_heads'));
        $connection->update(
            "update {$heads} set head_seq = ?, tail_bytes = tail_bytes + ?, tail_wire_bytes = tail_wire_bytes + ?,
                tail_oldest_at = case when tail_oldest_at <= ? then tail_oldest_at else ? end,
                tail_latest_at = case when tail_latest_at >= ? then tail_latest_at else ? end, updated_at = ?
                where document_id = ? and generation = ?",
            [$seq, $size, 4 * intdiv($size + 2, 3), $now, $now, $now, $now, $now, $key['document_id'], $key['generation']],
        );
        $this->state->markPending($locked, $locked->binding ?? throw new LogicException('Missing collaboration binding.'), $seq);
        $this->draining->assertAccepting();

        return new AppendResult($locked->documentId, $update->generation, $update->updateId, $seq, $sha256, duplicate: false);
    }

    private function checkedHash(UpdateEnvelope $update): string
    {
        $sha256 = $update->sha256();
        if (!hash_equals($sha256, strtolower($update->claimedSha256))) {
            throw CollaborationUpdateMismatchException::hash($update->updateId);
        }

        return $sha256;
    }

    /**
     * The checkpoint and the committed tail (C, H] of the document's current generation, read under the same locks an
     * append takes, so no append or publication lands between the parts.
     *
     * @throws NodeNotFoundException               the node is gone or in the trash
     * @throws CollaborationEpochMismatchException the generation is not the document's current one, or it was retired
     */
    public function snapshot(int|string $nodeId, int $generation): LogSnapshot
    {
        return $this->database->transaction(fn (): LogSnapshot => $this->read($this->lockCurrent($nodeId, $generation)));
    }

    /**
     * Return the separated document stateVersion and journal coordinates (generation, headSeq, checkpointSeq).
     *
     * @throws NodeNotFoundException               the node is gone or in the trash
     * @throws CollaborationEpochMismatchException the generation is not the document's current one, or it was retired
     */
    public function cursor(int|string $nodeId, int $generation): CommittedCursor
    {
        return $this->database->transaction(function () use ($nodeId, $generation): CommittedCursor {
            $locked = $this->lockCurrent($nodeId, $generation);
            $this->rooms->protocol($locked);
            $head = $this->rooms->head($locked);

            return new CommittedCursor($locked->stateVersion, $locked->generation, $head->headSeq ?? 0, $head->checkpointSeq ?? 0);
        });
    }

    private function lockCurrent(int|string $nodeId, int $generation): LockedDocumentState
    {
        $locked = $this->state->lock($nodeId);
        if ($locked->trashed) {
            throw NodeNotFoundException::forId($nodeId);
        }
        $this->rooms->assertGeneration($locked, $generation);

        return $locked;
    }

    /**
     * The checkpoint and the committed tail (C, H] of the locked document's current generation, read in the caller's
     * transaction, which took `$locked` with CollaborativeState::lock() (the compaction lease reads it so).
     * An incremental reader already at or past the checkpoint needs only the tail.
     *
     * @throws CollaborationEpochMismatchException the generation was retired
     */
    #[Internal]
    public function read(LockedDocumentState $locked, ?int $afterSeq = null): LogSnapshot
    {
        $this->rooms->protocol($locked);
        $head = $this->rooms->head($locked);
        $checkpointSeq = $head->checkpointSeq ?? 0;
        $headSeq = $head->headSeq ?? 0;
        $state = null;
        if ($afterSeq === null || $afterSeq < $checkpointSeq) {
            // Older documents releases include the payload in the lock token.
            /** @var object{content: array<string, mixed>, collabState: ?string} $state */
            $state = method_exists($this->state, 'loadState') ? $this->state->loadState($locked) : $locked;
        }

        $query = $this->table('collaboration_updates')
            ->where('document_id', Identity::key($locked->documentId))
            ->where('generation', $locked->generation)
            ->where('seq', '>', max($checkpointSeq, $afterSeq ?? 0))
            ->where('seq', '<=', $headSeq)
            ->orderBy('seq');
        if (in_array($this->database->driver(), ['mysql', 'mariadb'], true)) {
            // The transaction began with a plain read (the node, in lock()): on MySQL and MariaDB (REPEATABLE READ) a
            // plain read here would answer from that older snapshot and miss an append committed since, while the head
            // FOR UPDATE sees it. A locking read sees the committed rows, as every read after the lock does on
            // PostgreSQL, where locking the tail would only write a row lock into every tuple of it.
            $query->lockForUpdate();
        }
        $tail = $query
            ->get(['seq', 'update_id', 'payload', 'payload_raw', 'sha256'])
            ->map(fn (object $row): array => [
                'seq' => self::int($row->seq),
                'update_id' => Identity::stringify($row->update_id),
                'payload' => $this->stored($row->payload, in_array($row->payload_raw, [true, 1, '1', 't'], true)),
            ] + ($head?->profile === 'strict' ? ['sha256' => Identity::stringify($row->sha256)] : []))
            ->all();
        $tail = array_values($tail);

        return new LogSnapshot(
            documentId: $locked->documentId,
            generation: $locked->generation,
            stateVersion: $locked->stateVersion,
            type: $locked->type,
            schemaVersion: $locked->schemaVersion,
            content: $state?->content,
            checkpoint: $state?->collabState,
            checkpointSeq: $checkpointSeq,
            headSeq: $headSeq,
            tail: $tail,
            binding: $locked->binding ?? throw new LogicException('Missing stored binding.'),
            profile: $head->profile ?? 'standard',
        );
    }

    /** A retained receipt. Absence alone does not prove that the ID was never committed. */
    public function receipt(string $documentId, int $generation, string $updateId): ?Receipt
    {
        return $this->findReceipt($documentId, $generation, $updateId, lock: false);
    }

    /**
     * `$lock` makes it a locking read for a caller that holds the head lock: on MySQL (REPEATABLE READ) a plain read
     * would miss a receipt an append of the same id committed while this transaction waited for that lock (the same
     * split as NodeReadRepository::siblingQuery).
     */
    private function findReceipt(string $documentId, int $generation, string $updateId, bool $lock): ?Receipt
    {
        $query = $this->table('collaboration_receipts')
            ->where('document_id', Identity::key($documentId))
            ->where('generation', $generation)
            ->where('update_id', $updateId);
        if ($lock) {
            $query->lockForUpdate();
        }
        $row = $query->first(['seq', 'sha256']);

        return $row === null ? null : new Receipt($documentId, $generation, $updateId, self::int($row->seq), Identity::stringify($row->sha256));
    }

    /**
     * The drive's status read under the shared drive lock lock() holds, which an archive or a deletion takes
     * exclusively: one committed after the hub opened the room refuses the append here, so a new record never lands
     * after it (an archived drive is read-only, a drive being deleted is gone). A committed update still answers its
     * receipt above.
     *
     * @throws PermissionDeniedException the drive was archived
     * @throws NodeNotFoundException     the drive is being deleted or otherwise not usable
     */
    private function assertDriveWritable(LockedDocumentState $locked): void
    {
        $status = $locked->driveStatus;
        if ($status === DriveStatus::Archived) {
            throw PermissionDeniedException::forAbility(Ability::Edit->value);
        }
        if ($status !== DriveStatus::Active) {
            throw NodeNotFoundException::forId($locked->nodeId);
        }
    }

    /**
     * The hub's seed is the first record of a generation without checkpoint, built from the JSON of state version
     * `$expected`: another hub seeded first (a record or a checkpoint exists) or the JSON moved on since the hub loaded
     * it (a REST write while there is no Yjs state does not move the generation) — both refuse it, under the document lock and the head row lock.
     *
     * @throws CollaborationSeedConflictException
     */
    private function assertSeedable(LockedDocumentState $locked, int $headSeq, int $expected): void
    {
        // The size column tells whether a checkpoint exists without reading it; a locking read, as in read().
        $checkpointed = $locked->collabStateSize !== null;
        if ($headSeq > 0 || $checkpointed) {
            throw new CollaborationSeedConflictException($locked->nodeId);
        }
        if ($locked->stateVersion !== $expected) {
            throw new CollaborationSeedConflictException($locked->nodeId, $expected, $locked->stateVersion);
        }
    }

    private function table(string $entity): Builder
    {
        return $this->database->connection()->table($this->tables->table($entity));
    }

    /** A counter column as the driver returns it (an int, or a numeric string on some drivers). */
    private static function int(mixed $value): int
    {
        return is_int($value) || (is_string($value) && is_numeric($value)) ? (int) $value : throw new LogicException('[Vaulter] A collaboration counter is not an integer.');
    }

    /** @return resource */
    private function binary(string $bytes): mixed
    {
        $stream = fopen('php://memory', 'w+b');
        if ($stream === false) {
            throw new RuntimeException('Could not open a binary update stream.');
        }
        if (fwrite($stream, $bytes) !== strlen($bytes) || !fflush($stream) || !rewind($stream)) {
            fclose($stream);
            throw new RuntimeException('Could not bind the binary update.');
        }

        return $stream;
    }

    /** Both on-disk formats use the existing base64 wire format. */
    private function stored(mixed $value, bool $raw): string
    {
        if (is_resource($value)) {
            $value = stream_get_contents($value);
        }

        if (!is_string($value)) {
            throw new LogicException('Could not read the collaboration update payload.');
        }

        return $raw ? base64_encode($value) : $value;
    }
}
