<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Review;

use Closure;
use Illuminate\Database\Query\Builder;
use Packman\Attributes\Api;
use Packman\Attributes\Internal;
use UnexpectedValueException;
use Vaulter\Collaboration\Diagnostics\CollaborationDiagnostics;
use Vaulter\Collaboration\Persistence\Head;
use Vaulter\Collaboration\Persistence\LogTables;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Access\CollaborationAccessPolicy;
use Vaulter\Documents\Data\Snapshots\DocumentRevisionSnapshot;
use Vaulter\Documents\Facades\Documents;
use Vaulter\Documents\State\CollaborativeState;
use Vaulter\Documents\State\LockedDocumentState;
use Vaulter\Drive\Contracts\DriveHandle;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Exceptions\Access\MissingActorException;
use Vaulter\ValueObjects\Access\Actor;

/** Resolve a committed update to the immutable revision supplied by the document owner. */
#[Api]
final readonly class ReviewCheckpoints
{
    #[Internal]
    public function __construct(
        private VaulterDatabase $database,
        private CollaborativeState $state,
        private LogTables $log,
        private CollaborationDiagnostics $diagnostics,
        private CollaborationAccessPolicy $access,
    ) {}

    public function prepare(Actor $actor, ReviewTarget $target, int $deadlineSeconds = 1): ReviewCheckpoint
    {
        $current = $this->inspect($actor, $target);
        if ($current->status !== 'waiting') {
            return $current;
        }

        // Wait without holding the document lock. A wakeup or a cleared marker alone proves nothing.
        $this->diagnostics->flushGeneration($actor, $target->nodeId, $target->generation, $deadlineSeconds);

        return $this->inspect($actor, $target);
    }

    /**
     * The caller supplies the displayed revision and position on explicit selection. Write the
     * idempotent assignment or its outbox row with the document locked. Never call a remote service here.
     *
     * @param Closure(ReviewCheckpoint, DocumentRevisionSnapshot): void $assign
     */
    public function accept(Actor $actor, ReviewTarget $target, string $revisionId, int $coveredThrough, Closure $assign): ReviewCheckpoint
    {
        return $this->inspect($actor, $target, $revisionId, $coveredThrough, $assign);
    }

    /** @param null|Closure(ReviewCheckpoint, DocumentRevisionSnapshot): void $assign */
    private function inspect(
        Actor $actor,
        ReviewTarget $target,
        ?string $revisionId = null,
        ?int $coveredThrough = null,
        ?Closure $assign = null,
    ): ReviewCheckpoint {
        $user = $actor->authorizable() ?? throw MissingActorException::required();
        $nodeId = $target->nodeId;
        if (!$this->access->canViewDocumentNode($user, $nodeId)) {
            throw NodeNotFoundException::forId($nodeId);
        }

        return $this->database->transaction(function () use ($actor, $user, $nodeId, $target, $revisionId, $coveredThrough, $assign): ReviewCheckpoint {
            $locked = $this->state->lock($nodeId);
            if ($locked->trashed || !$this->access->canViewDocumentNode($user, $nodeId)) {
                throw NodeNotFoundException::forId($nodeId);
            }
            $drive = Vaulter::findDriveById($locked->driveId) ?? throw NodeNotFoundException::forId($nodeId);
            $handle = $drive->actingAs($user);
            if (!($handle->nodes()->abilities($nodeId)->flags[Ability::Edit->value] ?? false)) {
                throw PermissionDeniedException::forAbility(Ability::Edit->value);
            }
            if ($locked->generation !== $target->generation) {
                return new ReviewCheckpoint($target, 'generation_changed');
            }

            $head = $this->log->lockHead($locked->documentId, $locked->generation);
            $row = $this->log->rows('collaboration_receipts', $locked->documentId, $locked->generation)
                ->where('update_id', strtolower($target->updateId))->where('seq', $target->sequence);
            $receipt = (clone $row)->lockForUpdate()->first(['sha256', 'review_pins']);
            if ($head === null || $head->retiredAt !== null || $receipt === null
                || !is_string($receipt->sha256) || !hash_equals($receipt->sha256, strtolower($target->sha256))) {
                return new ReviewCheckpoint($target, 'invalid_receipt');
            }
            $revision = $this->revision($locked, $head, $handle, $target);
            $selected = $revision !== null && $assign !== null && $revisionId === $revision->id && $coveredThrough === $head->checkpointSeq;
            // Protect waiting requests before releasing the locks. A failed assignment rolls back the release.
            if ($head->profile === 'standard') {
                $this->setReviewPin($row, $receipt->review_pins, $actor, $target, pending: !$selected);
            }
            if ($revision === null) {
                return new ReviewCheckpoint($target, 'waiting', $head->checkpointSeq);
            }

            $changed = $head->checkpointSeq !== $target->sequence || $assign !== null;
            $proof = new ReviewCheckpoint(
                $target, $selected ? 'accepted' : ($changed ? 'selection_required' : 'candidate'),
                $head->checkpointSeq, $revision->stateVersion, $revision->id,
            );
            if ($selected) {
                $assign($proof, $revision);
            }

            return $proof;
        });
    }

    private function revision(LockedDocumentState $locked, Head $head, DriveHandle $handle, ReviewTarget $target): ?DocumentRevisionSnapshot
    {
        if ($locked->pending !== null || $head->checkpointSeq < $target->sequence
            || $head->checkpointSeq !== $head->headSeq || $head->checkpointVersion !== $locked->stateVersion) {
            return null;
        }

        $documents = Documents::in($handle);
        $current = $documents->content($target->nodeId);
        $revision = $current->revision;
        if ($current->epoch !== $target->generation || $current->stateVersion !== $head->checkpointVersion) {
            return null;
        }
        // Compaction may update the working copy without producing a revision (autosave interval).
        if ($current->dirty || $revision === null || $revision->stateVersion !== $current->stateVersion
            || $revision->epoch !== $target->generation) {
            $revision = $documents->snapshot($target->nodeId);
        }
        if ($revision->documentId !== $locked->documentId || $revision->epoch !== $target->generation
            || $revision->stateVersion !== $head->checkpointVersion || !$revision->isHead) {
            return null;
        }

        return $revision;
    }

    /** Repeated preparation is idempotent. Concurrent requests for the same receipt release only their own pin. */
    private function setReviewPin(Builder $row, mixed $stored, Actor $actor, ReviewTarget $target, bool $pending): void
    {
        $pins = is_string($stored) ? json_decode($stored, true, flags: JSON_THROW_ON_ERROR) : $stored ?? [];
        if (!is_array($pins)) {
            throw new UnexpectedValueException('Invalid review pins on collaboration receipt.');
        }
        $key = hash('sha256', json_encode([$actor->ref()->type, (string) $actor->ref()->id, $target->requestId], JSON_THROW_ON_ERROR));
        if (isset($pins[$key]) === $pending) {
            return;
        }
        if ($pending) {
            $pins[$key] = true;
        } else {
            unset($pins[$key]);
        }
        $row->update(['review_pins' => $pins === [] ? null : json_encode($pins, JSON_THROW_ON_ERROR)]);
    }
}
