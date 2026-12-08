<?php

declare(strict_types=1);

use Vaulter\Collaboration\Revocation\PermissionVersions;
use Vaulter\Collaboration\RoomTokens;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\Revocation;
use Vaulter\Drive\Access\AccessInvalidation;
use Vaulter\Drive\Access\Roles\RoleRegistry;
use Vaulter\Drive\Data\Access\GrantInput;
use Vaulter\Drive\Testing\Access\AccessTestHelpers;
use Vaulter\Testing\Fixtures\TestUser;
use Vaulter\ValueObjects\Access\ActorRef;

beforeEach(function (): void {
    Hub::configure();
});

it('tracks 4-vector drive, node, subject, and global permission versions across grants and minting', function (): void {
    ['drive' => $drive, 'folder' => $folder, 'grant' => $grant, 'node' => $node] = Revocation::inheritedDocument();
    $versions = app(PermissionVersions::class);
    $subject = new ActorRef(type: (new TestUser)->getMorphClass(), id: '1');

    $v0 = $versions->current((string) $node->drive_id, $node->getKey(), $subject);
    expect($v0->toClaim())->toBe([
        'drive' => 1,
        'node' => 0,
        'subject' => 1,
        'global' => 0,
    ]);

    // Direct node grant increments drive, node, and target subject (subject 2).
    $subject2 = new ActorRef(type: (new TestUser)->getMorphClass(), id: '2');
    $direct = $drive->access()->grant($node->getKey(), new GrantInput(subject: Revocation::subject(2), role: RoleRegistry::READER));
    $afterNodeGrant1 = $versions->current((string) $node->drive_id, $node->getKey(), $subject);
    $afterNodeGrant2 = $versions->current((string) $node->drive_id, $node->getKey(), $subject2);

    expect($afterNodeGrant1->node)->toBe(1)
        ->and($afterNodeGrant1->subject)->toBe(1) // subject 1 unchanged
        ->and($afterNodeGrant2->subject)->toBe(1) // subject 2 bumped
        ->and($afterNodeGrant1->drive)->toBe(2);

    // Revoking subject 2's grant increments subject 2 and node without double-bumping subject 1.
    $drive->access()->revoke($node->getKey(), $direct->id);
    $afterRevoke2 = $versions->current((string) $node->drive_id, $node->getKey(), $subject2);
    expect($afterRevoke2->node)->toBe(2)
        ->and($afterRevoke2->subject)->toBe(2);

    $minted = app(RoomTokens::class)->mint(
        $subject,
        (string) $node->getKey(),
        (string) $node->drive_id,
        null,
        0,
        1,
        true,
        'yjs',
        'yjs-update-v1',
        now()->getTimestamp() + 300,
    );
    expect($minted['permissions_version'])->toBe([
        'drive' => 3,
        'node' => 2,
        'subject' => 1,
        'global' => 0,
    ]);
});

it('enforces server-side 4-tuple pv fencing with HTTP 409 across all four coordinates', function (): void {
    ['drive' => $drive, 'node' => $node] = Revocation::inheritedDocument();
    AccessTestHelpers::grant($node, RoleRegistry::WRITER, subjectId: 1);
    $actor = new ActorRef(type: (new TestUser)->getMorphClass(), id: '1');
    $token = Hub::token($node);
    $currentPv = app(PermissionVersions::class)->current((string) $node->drive_id, $node->getKey(), $actor)->toClaim();

    // Fresh pv succeeds on append & load.
    Hub::call('load', ['room' => Hub::room($node), 'pv' => $currentPv], $token)->assertOk();
    Hub::call('append', Hub::seedBody($node, 'u1') + ['pv' => $currentPv], $token)->assertOk();

    // Stale node vector triggers HTTP 409 collaboration_permissions_stale.
    $staleNode = [...$currentPv, 'node' => max(0, $currentPv['node'] - 1)];
    if ($currentPv['node'] === 0) {
        $g = $drive->access()->grant($node->getKey(), new GrantInput(subject: Revocation::subject(8), role: RoleRegistry::READER));
        $staleNode = $currentPv;
    }
    Hub::call('append', Hub::appendBody($node, 'u-stale-node') + ['pv' => $staleNode], $token)
        ->assertStatus(409)
        ->assertJsonPath('code', 'collaboration_permissions_stale');

    // Re-read current, advance subject vector by revoking/granting on subject 1, verify stale subject returns 409.
    $fresh = app(PermissionVersions::class)->current((string) $node->drive_id, $node->getKey(), $actor)->toClaim();
    $g1 = $drive->access()->grant($node->getKey(), new GrantInput(subject: Revocation::subject(1), role: RoleRegistry::WRITER));
    Hub::call('load', ['room' => Hub::room($node), 'pv' => $fresh], $token)
        ->assertStatus(409)
        ->assertJsonPath('code', 'collaboration_permissions_stale');

    // Advance global coordinate, verify stale global coordinate returns 409.
    $fresh2 = app(PermissionVersions::class)->current((string) $node->drive_id, $node->getKey(), $actor)->toClaim();
    app(AccessInvalidation::class)->changed(null, 'host-role');
    Hub::call('append', Hub::appendBody($node, 'u-stale-global') + ['pv' => $fresh2], $token)
        ->assertStatus(409)
        ->assertJsonPath('code', 'collaboration_permissions_stale');

    // Malformed pv fails 422 cleanly.
    Hub::call('append', Hub::appendBody($node, 'u-bad-pv') + ['pv' => ['drive' => 1]], $token)
        ->assertUnprocessable();
});
