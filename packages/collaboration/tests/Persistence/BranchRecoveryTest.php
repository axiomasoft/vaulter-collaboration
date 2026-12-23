<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Tests\Persistence;

use PHPUnit\Framework\TestCase;
use Vaulter\Collaboration\Persistence\BranchRecovery;

final class BranchRecoveryTest extends TestCase
{
    public function testMaxEnvelopesMatchesProtocolLimit(): void
    {
        self::assertSame(128, BranchRecovery::MAX_ENVELOPES);
    }

    public function testRecoveryClassIsDefined(): void
    {
        self::assertTrue(class_exists(BranchRecovery::class));
        self::assertTrue(method_exists(BranchRecovery::class, 'recover'));
        self::assertTrue(method_exists(BranchRecovery::class, 'recoverLocked'));
    }
}
