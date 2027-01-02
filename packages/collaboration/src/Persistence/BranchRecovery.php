<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Closure;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\RoomOwnership;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Documents\State\LockedDocumentState;

/**
 * Transactional strict-profile branch recovery.
 * Writes a contiguous sequence of envelopes (H+1..H+N) in one PostgreSQL transaction;
 * if any envelope fails, the entire batch including head position, receipts, and pending marker rolls back.
 */
#[Internal]
final readonly class BranchRecovery
{
    public const int MAX_ENVELOPES = 128;

    public function __construct(
        private VaulterDatabase $database,
        private CollaborativeState $state,
        private RoomOwnership $rooms,
        private UpdateLog $updates,
    ) {}

    /**
     * @param  list<UpdateEnvelope>                                                                     $envelopes
     * @param  Closure(LockedDocumentState): void                                                       $authorize
     * @return array{generation: int, from_seq: int, to_seq: int, receipts: list<array<string, mixed>>}
     */
    public function recover(
        int|string $nodeId,
        int $generation,
        string $ownerId,
        int $ownerFence,
        int $baseSeq,
        array $envelopes,
        Closure $authorize,
    ): array {
        return $this->database->transaction(function () use ($nodeId, $generation, $ownerId, $ownerFence, $baseSeq, $envelopes, $authorize): array {
            $locked = $this->state->lock($nodeId);
            $authorize($locked);
            $this->rooms->assertGeneration($locked, $generation);
            $head = $this->rooms->assertStrictRecovery($locked, $ownerId, $ownerFence);

            return $this->recoverLocked($locked, $head, $baseSeq, $envelopes);
        });
    }

    /**
     * @param  list<UpdateEnvelope>                                                                     $envelopes
     * @return array{generation: int, from_seq: int, to_seq: int, receipts: list<array<string, mixed>>}
     */
    public function recoverLocked(
        LockedDocumentState $locked,
        Head $head,
        int $baseSeq,
        array $envelopes,
    ): array {
        if ($head->profile !== 'strict') {
            throw new RoomWriteConflict(RoomConflictReason::StrictProfileRequired);
        }
        if ($envelopes === [] || count($envelopes) > self::MAX_ENVELOPES) {
            throw new RoomWriteConflict(RoomConflictReason::InvalidRecoveryBatch);
        }
        if ($head->headSeq !== $baseSeq) {
            throw new RoomWriteConflict(RoomConflictReason::BaseMoved, $baseSeq < $head->headSeq ? $this->updates->read($locked, $baseSeq) : null);
        }

        $cursor = $head->headSeq;
        $receipts = [];
        foreach ($envelopes as $envelope) {
            $result = $this->updates->writeLocked(
                $locked,
                $head,
                $envelope,
                baseSeq: $cursor,
                allowDuplicate: false,
                headSeq: $cursor,
            );
            $cursor = $result->seq;
            $receipts[] = $result->ack();
        }

        return [
            'generation' => $locked->generation,
            'from_seq' => $baseSeq,
            'to_seq' => $cursor,
            'receipts' => $receipts,
        ];
    }
}
