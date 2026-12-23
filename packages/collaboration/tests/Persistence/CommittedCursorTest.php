<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Tests\Persistence;

use InvalidArgumentException;
use PHPUnit\Framework\TestCase;
use Vaulter\Collaboration\Persistence\CommittedCursor;

final class CommittedCursorTest extends TestCase
{
    public function test_returns_both_state_version_and_journal_positions_without_substitution(): void
    {
        $cursor = new CommittedCursor(
            stateVersion: 70,
            generation: 4,
            headSeq: 22,
            checkpointSeq: 18,
        );

        self::assertSame(70, $cursor->stateVersion);
        self::assertSame(4, $cursor->generation);
        self::assertSame(22, $cursor->headSeq);
        self::assertSame(18, $cursor->checkpointSeq);
        self::assertNotSame($cursor->stateVersion, $cursor->headSeq);
        self::assertTrue($cursor->hasCheckpoint());
        self::assertSame(4, $cursor->pendingTailCount());
        self::assertSame([
            'state_version' => 70,
            'generation' => 4,
            'head_seq' => 22,
            'checkpoint_seq' => 18,
        ], $cursor->toArray());
    }

    public function test_stale_or_repeated_ack_does_not_regress_cursor(): void
    {
        $cursor = new CommittedCursor(
            stateVersion: 70,
            generation: 4,
            headSeq: 22,
            checkpointSeq: 18,
        );

        self::assertSame($cursor, $cursor->acknowledge(generation: 4, seq: 22));
        self::assertSame($cursor, $cursor->acknowledge(generation: 4, seq: 20, checkpointSeq: 10, stateVersion: 50));
    }

    public function test_forward_ack_advances_head_checkpoint_and_state_version_monotonically(): void
    {
        $cursor = new CommittedCursor(
            stateVersion: 70,
            generation: 4,
            headSeq: 22,
            checkpointSeq: 18,
        );

        $next = $cursor->acknowledge(generation: 4, seq: 23, checkpointSeq: 20, stateVersion: 71);

        self::assertSame(71, $next->stateVersion);
        self::assertSame(4, $next->generation);
        self::assertSame(23, $next->headSeq);
        self::assertSame(20, $next->checkpointSeq);
    }

    public function test_cross_generation_ack_is_rejected(): void
    {
        $cursor = new CommittedCursor(stateVersion: 70, generation: 4, headSeq: 22, checkpointSeq: 18);

        $this->expectException(InvalidArgumentException::class);
        $cursor->acknowledge(generation: 5, seq: 23);
    }

    public function test_head_seq_below_checkpoint_seq_is_rejected(): void
    {
        $this->expectException(InvalidArgumentException::class);
        new CommittedCursor(stateVersion: 70, generation: 4, headSeq: 17, checkpointSeq: 18);
    }
}
