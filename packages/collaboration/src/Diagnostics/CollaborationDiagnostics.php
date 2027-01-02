<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Diagnostics;

use Illuminate\Contracts\Auth\Access\Authorizable;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Carbon;
use LogicException;
use Packman\Attributes\Api;
use Packman\Attributes\Internal;
use Throwable;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Collaboration\Drain\DrainState;
use Vaulter\Collaboration\Drain\DrainWaiter;
use Vaulter\Collaboration\Persistence\CompactionLeases;
use Vaulter\Collaboration\Persistence\Head;
use Vaulter\Collaboration\Persistence\LogTables;
use Vaulter\Collaboration\Revocation\ControlTransport;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Access\CollaborationAccessPolicy;
use Vaulter\Documents\Exceptions\NotADocumentException;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Documents\State\LockedDocumentState;
use Vaulter\Documents\State\PendingMarker;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Exceptions\Access\MissingActorException;
use Vaulter\Support\Identity;
use Vaulter\ValueObjects\Access\Actor;

/**
 * Operator diagnostics and explicit flush-to-checkpoint control over active collaboration rooms.
 */
#[Api]
final readonly class CollaborationDiagnostics
{
    #[Internal]
    public function __construct(
        private VaulterDatabase $database,
        private CollaborativeState $state,
        private LogTables $log,
        private CompactionLeases $leases,
        private DrainState $draining,
        private DrainWaiter $waiter,
        private ControlTransport $control,
        private CollaborationOptions $config,
        private CollaborationAccessPolicy $access,
    ) {}

    /**
     * Diagnostic state of `$nodeId`'s current generation, or null if gone/invisible to `$actor`.
     */
    public function forDocument(Actor $actor, int|string $nodeId): ?RoomDiagnostics
    {
        if (!$actor->isSystem()) {
            $user = $actor->authorizable();
            if (!$user instanceof Authorizable || !$this->access->canViewDocumentNode($user, $nodeId)) {
                return null;
            }
        }

        return $this->database->transaction(function () use ($actor, $nodeId): ?RoomDiagnostics {
            $locked = $this->lockSafe($nodeId);
            if ($locked === null || (!$actor->isSystem() && ($locked->trashed
                || !$this->access->canViewDocumentNode($actor->authorizable() ?? throw MissingActorException::required(), $nodeId)))) {
                return null;
            }

            $head = $this->log->heads($this->log->rows('collaboration_heads', $locked->documentId, $locked->generation))[0] ?? null;
            $now = $this->log->leaseClock();

            return new RoomDiagnostics(
                nodeId: $locked->nodeId,
                documentId: $locked->documentId,
                generation: $locked->generation,
                protocol: $head->protocol ?? $locked->binding->protocol ?? 'yjs',
                profile: $head->profile ?? 'standard',
                headSeq: $head->headSeq ?? 0,
                checkpointSeq: $head->checkpointSeq ?? 0,
                checkpointVersion: $head->checkpointVersion ?? $locked->stateVersion,
                pendingUpdates: $head !== null ? max(0, $head->headSeq - $head->checkpointSeq) : 0,
                tailBytes: $head->tailBytes ?? 0,
                tailWireBytes: $head->tailWireBytes ?? 0,
                tailOldestAt: $head?->tailOldestAt?->toImmutable(),
                tailLatestAt: $head?->tailLatestAt?->toImmutable(),
                leased: $head !== null && $head->leased($now),
                leaseOwner: $head?->leaseOwner,
                leaseExpiresAt: $head?->leaseExpiresAt?->toImmutable(),
                drainRequestedAt: $head?->drainRequestedAt?->toImmutable(),
                pending: $locked->pending !== null,
                markedThroughSequence: $locked->pending?->throughSeq,
                draining: $this->isDraining(),
                driveId: $locked->driveId,
                tenantId: $locked->tenantId,
                compactionRefusal: $head?->compactionRefusal,
                refusedAt: $head?->refusedAt?->toImmutable(),
                refusalCount: $head->refusalCount ?? 0,
                refusedThroughSeq: $head?->refusedThroughSeq,
            );
        });
    }

    /**
     * Aggregated backlog and lease report across open collaboration generations.
     */
    public function pendingSummary(?string $protocol = null, int $limit = 50): PendingBacklogReport
    {
        $maxItems = max(1, min($limit, 500));
        $now = Carbon::now();
        $leaseNow = $this->log->leaseClock();
        $totalPending = 0;
        $dueCount = 0;
        $totalTailBytes = 0;
        $totalTailWireBytes = 0;
        $oldest = null;
        $activeLeases = 0;
        $expiredLeases = 0;
        $refused = 0;
        $refusedItems = [];
        $items = [];

        $heads = $this->log->scan(static fn (Builder $query): Builder => $query
            ->whereNull('retired_at')
            ->where(static fn (Builder $inner): Builder => $inner
                ->whereColumn('head_seq', '>', 'checkpoint_seq')
                ->orWhereNotNull('drain_requested_at')
                ->orWhereNotNull('lease_token')));

        foreach ($heads as $head) {
            if ($protocol !== null && !$this->matchesProtocol($head, $protocol)) {
                continue;
            }

            $pendingUpdates = max(0, $head->headSeq - $head->checkpointSeq);
            $hasPendingWork = $pendingUpdates > 0 || $head->drainRequestedAt !== null;
            $leased = $head->leased($leaseNow);
            $leaseExpired = $head->leaseToken !== null && !$leased;
            $due = $head->drainRequestedAt !== null || $this->isDue($head, $now);

            if ($leased) {
                $activeLeases++;
            } elseif ($leaseExpired) {
                $expiredLeases++;
            }

            if (!$hasPendingWork && !$leased && !$leaseExpired) {
                continue;
            }

            if ($hasPendingWork) {
                $totalPending++;
            }
            if ($due) {
                $dueCount++;
            }
            $totalTailBytes += $head->tailBytes;
            $totalTailWireBytes += $head->tailWireBytes;
            if ($pendingUpdates > 0 && $head->tailOldestAt !== null && ($oldest === null || $head->tailOldestAt->lessThan($oldest))) {
                $oldest = $head->tailOldestAt;
            }

            // Surface refusals even if ordinary backlog fills the sample (doctor asks for one).
            $isRefused = $head->compactionRefusal !== null;
            if ($isRefused) {
                $refused++;
            }
            if (count($isRefused ? $refusedItems : $items) < $maxItems) {
                $item = [
                    'document_id' => $head->documentId,
                    'generation' => $head->generation,
                    'protocol' => $head->protocol,
                    'profile' => $head->profile,
                    'compaction_refusal' => $head->compactionRefusal,
                    'refused_at' => $head->refusedAt?->toImmutable()->toIso8601ZuluString(),
                    'refusal_count' => $head->refusalCount,
                    'refused_through_seq' => $head->refusedThroughSeq,
                    'pending_updates' => $pendingUpdates,
                    'tail_bytes' => $head->tailBytes,
                    'tail_wire_bytes' => $head->tailWireBytes,
                    'tail_oldest_at' => $head->tailOldestAt?->toImmutable()->toIso8601ZuluString(),
                    'drain_requested_at' => $head->drainRequestedAt?->toImmutable()->toIso8601ZuluString(),
                    'leased' => $leased,
                    'lease_expired' => $leaseExpired,
                    'due' => $due,
                ];
                if ($isRefused) {
                    $refusedItems[] = $item;
                } else {
                    $items[] = $item;
                }
            }
        }

        $oldestAgeSeconds = $oldest !== null ? max(0, (int) $oldest->diffInSeconds($now, absolute: false)) : null;

        return new PendingBacklogReport(
            totalPendingDocuments: $totalPending,
            dueForCompactionCount: $dueCount,
            totalTailBytes: $totalTailBytes,
            totalTailWireBytes: $totalTailWireBytes,
            oldestTailAgeSeconds: $oldestAgeSeconds,
            activeLeasesCount: $activeLeases,
            expiredLeasesCount: $expiredLeases,
            draining: $this->isDraining(),
            items: array_slice([...$refusedItems, ...$items], 0, $maxItems),
            refusedDocuments: $refused,
        );
    }

    /**
     * Request an immediate hub compaction checkpoint for `$nodeId` and wait up to `$deadlineSeconds`.
     *
     * @throws MissingActorException     when the actor is invalid
     * @throws NodeNotFoundException     when the node is missing, not a document, or invisible to `$actor`
     * @throws NotADocumentException     when the node is not a document (system actor)
     * @throws PermissionDeniedException when the actor lacks Edit permission on the document
     */
    public function flushDocument(Actor $actor, int|string $nodeId, ?int $deadlineSeconds = null): FlushCheckpointResult
    {
        return $this->flushGeneration($actor, $nodeId, null, $deadlineSeconds);
    }

    #[Internal]
    public function flushGeneration(Actor $actor, int|string $nodeId, ?int $generation, ?int $deadlineSeconds): FlushCheckpointResult
    {
        if ($this->database->connection()->transactionLevel() > 0) {
            throw new LogicException('[Vaulter] CollaborationDiagnostics::flushDocument() cannot run inside a database transaction.');
        }

        $deadline = max(1, $deadlineSeconds ?? $this->config->restoreDeadline());
        $user = null;
        if (!$actor->isSystem()) {
            $user = $actor->authorizable() ?? throw MissingActorException::required();
            if (!$this->access->canViewDocumentNode($user, $nodeId)) {
                throw NodeNotFoundException::forId($nodeId);
            }
        }

        $locked = $this->database->transaction(fn (): LockedDocumentState => $this->state->lock($nodeId));
        if (!$actor->isSystem() && $locked->trashed) {
            throw NodeNotFoundException::forId($nodeId);
        }

        if ($user instanceof Authorizable) {
            $drive = Vaulter::findDriveById($locked->driveId) ?? throw NodeNotFoundException::forId($nodeId);
            $abilities = $drive->actingAs($user)->nodes()->abilities($locked->nodeId);
            if (!($abilities->flags[Ability::Edit->value] ?? false)) {
                throw PermissionDeniedException::forAbility(Ability::Edit->value);
            }
        }

        if ($generation !== null && $locked->generation !== $generation) {
            return new FlushCheckpointResult(
                $locked->nodeId, false, false, false, $locked->generation,
                $locked->stateVersion, null, $deadline, 'generation_changed',
            );
        }

        $marker = $locked->pending;
        if ($marker === null) {
            return new FlushCheckpointResult(
                nodeId: $locked->nodeId,
                settled: true,
                drainRequested: false,
                wakeupDispatched: false,
                generation: $locked->generation,
                checkpointVersion: $locked->stateVersion,
                markedThroughSequence: null,
                deadlineSeconds: $deadline,
                reason: 'already_settled',
            );
        }

        $drainRequested = $this->leases->requestDrain($marker);
        if (!$drainRequested) {
            $current = $this->database->transaction(fn (): LockedDocumentState => $this->state->lock($nodeId));
            $settled = $current->pending === null || $current->pending->generation !== $marker->generation;

            return new FlushCheckpointResult(
                nodeId: $current->nodeId,
                settled: $settled,
                drainRequested: false,
                wakeupDispatched: false,
                generation: $current->generation,
                checkpointVersion: $current->stateVersion,
                markedThroughSequence: $current->pending?->throughSeq,
                deadlineSeconds: $deadline,
                reason: $settled ? 'already_settled' : 'pending_timeout',
            );
        }

        $wakeupDispatched = $this->dispatchCompactionWakeup($locked->nodeId);
        $this->waiter->wait($marker, fn (): bool => $this->isSettled($marker), $deadline);

        $after = $this->database->transaction(fn (): ?LockedDocumentState => $this->lockSafe($nodeId));
        $settled = $after === null || $after->pending === null || $after->pending->generation !== $marker->generation;

        return new FlushCheckpointResult(
            nodeId: Identity::stringify($nodeId),
            settled: $settled,
            drainRequested: true,
            wakeupDispatched: $wakeupDispatched,
            generation: $after->generation ?? $marker->generation,
            checkpointVersion: $after->stateVersion ?? $locked->stateVersion,
            markedThroughSequence: $after?->pending?->throughSeq,
            deadlineSeconds: $deadline,
            reason: $settled ? 'settled' : 'pending_timeout',
        );
    }

    private function lockSafe(int|string $nodeId): ?LockedDocumentState
    {
        try {
            return $this->state->lock($nodeId);
        } catch (NodeNotFoundException|NotADocumentException) {
            return null;
        }
    }

    private function isSettled(PendingMarker $marker): bool
    {
        $current = $this->database->transaction(fn (): ?PendingMarker => $this->state->lockByDocumentId($marker->documentId)?->pending);

        return $current === null || $current->generation !== $marker->generation;
    }

    private function dispatchCompactionWakeup(string $nodeId): bool
    {
        if ($this->control->name() === 'none') {
            return false;
        }

        try {
            $payload = json_encode([
                'v' => 1,
                'type' => 'compaction_wakeup',
                'document_id' => $nodeId,
            ], JSON_THROW_ON_ERROR);
            $this->control->publish($payload);

            return true;
        } catch (Throwable) {
            return false;
        }
    }

    private function matchesProtocol(Head $head, string $protocol): bool
    {
        return str_contains($protocol, '/')
            ? $head->protocol === $protocol
            : str_starts_with($head->protocol, $protocol.'/');
    }

    private function isDue(Head $head, Carbon $now): bool
    {
        $strict = $head->profile === 'strict';
        $updatesThreshold = $strict ? $this->config->strictCompactionTriggerUpdates() : $this->config->compactionTriggerUpdates();
        if ($head->headSeq - $head->checkpointSeq >= $updatesThreshold) {
            return true;
        }

        $triggerTime = $strict ? $head->tailLatestAt : $head->tailOldestAt;
        $bytesThreshold = $strict ? $this->config->strictCompactionTriggerBytes() : $this->config->compactionTriggerBytes();
        $ageThreshold = $strict ? $this->config->strictCompactionTriggerAge() : $this->config->compactionTriggerAge();

        return $head->tailBytes >= $bytesThreshold
            || ($triggerTime !== null && $triggerTime->lessThanOrEqualTo($now->copy()->subSeconds($ageThreshold)));
    }

    private function isDraining(): bool
    {
        try {
            return $this->draining->since() !== null;
        } catch (Throwable) {
            return false;
        }
    }
}
