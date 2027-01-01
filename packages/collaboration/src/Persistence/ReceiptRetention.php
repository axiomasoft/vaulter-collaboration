<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Generator;
use Illuminate\Database\Query\Builder;
use Illuminate\Support\Carbon;
use Illuminate\Support\Str;
use LogicException;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Collaboration\Exceptions\CollaborationUpdateMismatchException;
use Vaulter\Configuration\DatabaseOptions;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\State\CollaborativeState;

/**
 * Standard envelopes have no base sequence. Once a receipt has been removed, only a UUIDv7 at or
 * above the generation's durable time floor can prove that a missing ID was never pruned.
 * Strict rooms need the exact sequence and digest for every overlapping client clock.
 */
#[Internal]
final readonly class ReceiptRetention
{
    public const int BATCH_SIZE = 500;

    public function __construct(
        private VaulterDatabase $database,
        private DatabaseOptions $tables,
        private LogTables $log,
        private CollaborativeState $state,
        private CollaborationOptions $options,
    ) {}

    /** Called only on a receipt miss under the head lock. Existing receipts always take precedence. */
    public static function assertFresh(Head $head, string $updateId): void
    {
        if ($head->profile !== 'standard') {
            return;
        }
        $timestamp = Str::isUuid($updateId) && $updateId[14] === '7' ? strtolower(substr($updateId, 0, 13)) : null;
        if ($head->receiptFloor !== null && ($timestamp === null || strcmp($timestamp, $head->receiptFloor) < 0)) {
            throw new CollaborationUpdateMismatchException($updateId, 'receipt_expired');
        }
        // A forged clock must not pin a receipt indefinitely or move the floor ahead of other writers.
        if ($timestamp !== null && strcmp($timestamp, self::prefix(Carbon::now()->addDay())) > 0) {
            throw new CollaborationUpdateMismatchException($updateId, 'future_update_id');
        }
    }

    /** @return Generator<int, Head> */
    public function candidates(Carbon $cutoff): Generator
    {
        if (!$this->options->receiptPruningEnabled()) {
            return;
        }

        $heads = $this->tables->table('collaboration_heads');
        $receipts = $this->tables->table('collaboration_receipts');
        $due = $this->expired($this->log->table('collaboration_receipts'), $cutoff)
            ->whereColumn($receipts.'.document_id', $heads.'.document_id')
            ->whereColumn($receipts.'.generation', $heads.'.generation')
            ->whereColumn($receipts.'.seq', '<=', $heads.'.checkpoint_seq');

        yield from $this->log->scan(static fn (Builder $query): Builder => $query
            ->useWritePdo()->whereNull('retired_at')->where('profile', 'standard')
            ->where('checkpoint_seq', '>', 0)->whereExists($due));
    }

    public function countDue(Head $candidate, Carbon $cutoff): int
    {
        return $this->database->transaction(function () use ($candidate, $cutoff): int {
            $head = $this->lockCurrent($candidate);

            return $head === null ? 0 : $this->eligible($head, $cutoff)->count();
        });
    }

    /** Recheck a scan candidate and spend at most one batch under the normal document → head lock order. */
    public function pruneBatch(Head $candidate, Carbon $cutoff): int
    {
        return $this->database->transaction(function () use ($candidate, $cutoff): int {
            $head = $this->lockCurrent($candidate);
            if ($head === null) {
                return 0;
            }

            $eligible = $this->eligible($head, $cutoff);
            $ids = (clone $eligible)->orderBy('committed_at')->orderBy('seq')
                ->limit(self::BATCH_SIZE)->lockForUpdate()->pluck('update_id');
            if ($ids->isEmpty()) {
                return 0;
            }

            // Increasing retention later must never reopen an expired ID.
            $floor = self::prefix($cutoff);
            if ($head->receiptFloor === null || strcmp($head->receiptFloor, $floor) < 0) {
                $this->log->rows('collaboration_heads', $head->documentId, $head->generation)
                    ->update(['receipt_floor' => $floor]);
            }

            return $eligible->whereIn('update_id', $ids)->delete();
        });
    }

    private function lockCurrent(Head $candidate): ?Head
    {
        if (!$this->options->receiptPruningEnabled()) {
            return null;
        }

        $document = $this->state->lockByDocumentId($candidate->documentId);
        if ($document === null || $document->generation !== $candidate->generation) {
            return null;
        }
        $head = $this->log->lockHead($document->documentId, $document->generation);

        return $head !== null && $head->retiredAt === null && $head->profile === 'standard' ? $head : null;
    }

    private function eligible(Head $head, Carbon $cutoff): Builder
    {
        $query = $this->log->rows('collaboration_receipts', $head->documentId, $head->generation)
            ->useWritePdo()->where('seq', '<=', $head->checkpointSeq);

        return $this->expired($query, $cutoff);
    }

    private function expired(Builder $query, Carbon $cutoff): Builder
    {
        // Match assertFresh's strcmp even when the database sorts digit runs numerically.
        $prefix = match ($this->database->driver()) {
            'pgsql' => 'lower(substr(update_id, 1, 13)) COLLATE "C"',
            'sqlite' => 'lower(substr(update_id, 1, 13)) COLLATE BINARY',
            'mysql', 'mariadb' => 'CAST(lower(substr(update_id, 1, 13)) AS BINARY)',
            default => throw new LogicException('Unsupported database driver for receipt pruning.'),
        };

        return $query->whereNull('review_pins')->where('committed_at', '<', $cutoff)
            ->whereRaw("(substr(update_id, 15, 1) <> '7' or {$prefix} < ?)", [self::prefix($cutoff)]);
    }

    private static function prefix(Carbon $time): string
    {
        $milliseconds = max(0, $time->getTimestamp()) * 1000;

        return sprintf('%08x-%04x', $milliseconds >> 16, $milliseconds & 0xFFFF);
    }
}
