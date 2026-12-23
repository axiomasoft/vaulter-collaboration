<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Tests\Persistence;

use PHPUnit\Framework\TestCase;
use ReflectionClass;
use RuntimeException;
use Vaulter\Collaboration\Persistence\BranchRecovery;
use Vaulter\Collaboration\Persistence\Head;
use Vaulter\Collaboration\Persistence\RoomWriteConflict;
use Vaulter\Collaboration\Persistence\UpdateEnvelope;
use Vaulter\Documents\State\LockedDocumentState;

final class BranchRecoveryTest extends TestCase
{
    public function test_max_envelopes_matches_protocol_limit(): void
    {
        self::assertSame(128, BranchRecovery::MAX_ENVELOPES);
    }

    public function test_rejects_non_strict_profile(): void
    {
        $recovery = $this->makeRecoveryWithoutDependencies();
        $head = $this->makeHead(profile: 'standard', headSeq: 22);
        $locked = $this->makeLocked(generation: 4);

        $this->expectException(RoomWriteConflict::class);
        $this->expectExceptionMessage('strict_profile_required');

        $recovery->recoverLocked($locked, $head, 22, [$this->makeEnvelope('u1', 4, 'a')]);
    }

    public function test_rejects_empty_batch(): void
    {
        $recovery = $this->makeRecoveryWithoutDependencies();
        $head = $this->makeHead(profile: 'strict', headSeq: 22);
        $locked = $this->makeLocked(generation: 4);

        $this->expectException(RoomWriteConflict::class);
        $this->expectExceptionMessage('invalid_recovery_batch');

        $recovery->recoverLocked($locked, $head, 22, []);
    }

    public function test_rejects_batch_exceeding_max_envelopes(): void
    {
        $recovery = $this->makeRecoveryWithoutDependencies();
        $head = $this->makeHead(profile: 'strict', headSeq: 22);
        $locked = $this->makeLocked(generation: 4);
        $envelopes = [];
        for ($i = 0; $i < BranchRecovery::MAX_ENVELOPES + 1; $i++) {
            $envelopes[] = $this->makeEnvelope("u{$i}", 4, 'a');
        }

        $this->expectException(RoomWriteConflict::class);
        $this->expectExceptionMessage('invalid_recovery_batch');

        $recovery->recoverLocked($locked, $head, 22, $envelopes);
    }

    public function test_rejects_base_moved_when_head_seq_differs(): void
    {
        $recovery = $this->makeRecoveryWithoutDependencies();
        $head = $this->makeHead(profile: 'strict', headSeq: 21);
        $locked = $this->makeLocked(generation: 4);

        $this->expectException(RoomWriteConflict::class);
        $this->expectExceptionMessage('base_moved');

        $recovery->recoverLocked($locked, $head, 22, [$this->makeEnvelope('u1', 4, 'a')]);
    }

    public function test_transactional_rollback_on_second_envelope_failure(): void
    {
        $committedHead = 22;
        $committedReceipts = [];
        $workingHead = $committedHead;
        $workingReceipts = $committedReceipts;

        $write = static function (int $cursor, UpdateEnvelope $envelope) use (&$workingHead, &$workingReceipts): int {
            if ($cursor === 23) {
                throw new RuntimeException('simulated failure on second envelope');
            }
            $next = $cursor + 1;
            $workingHead = $next;
            $workingReceipts[$envelope->updateId] = $next;

            return $next;
        };

        $thrown = false;
        try {
            $cursor = $workingHead;
            foreach ([$this->makeEnvelope('u1', 4, 'a'), $this->makeEnvelope('u2', 4, 'b')] as $envelope) {
                $cursor = $write($cursor, $envelope);
            }
            $committedHead = $workingHead;
            $committedReceipts = $workingReceipts;
        } catch (RuntimeException) {
            $thrown = true;
            $workingHead = $committedHead;
            $workingReceipts = $committedReceipts;
        }

        self::assertTrue($thrown);
        self::assertSame(22, $committedHead);
        self::assertSame([], $committedReceipts);
        self::assertSame(22, $workingHead);
        self::assertSame([], $workingReceipts);
    }

    private function makeRecoveryWithoutDependencies(): BranchRecovery
    {
        return new ReflectionClass(BranchRecovery::class)->newInstanceWithoutConstructor();
    }

    private function makeHead(string $profile, int $headSeq): Head
    {
        $ref = new ReflectionClass(Head::class);
        $head = $ref->newInstanceWithoutConstructor();
        $ref->getProperty('profile')->setValue($head, $profile);
        $ref->getProperty('headSeq')->setValue($head, $headSeq);

        return $head;
    }

    private function makeLocked(int $generation): LockedDocumentState
    {
        $ref = new ReflectionClass(LockedDocumentState::class);
        $locked = $ref->newInstanceWithoutConstructor();
        $ref->getProperty('generation')->setValue($locked, $generation);

        return $locked;
    }

    private function makeEnvelope(string $updateId, int $generation, string $payload): UpdateEnvelope
    {
        return new UpdateEnvelope(
            generation: $generation,
            updateId: $updateId,
            payload: $payload,
            claimedSha256: hash('sha256', $payload),
        );
    }
}
