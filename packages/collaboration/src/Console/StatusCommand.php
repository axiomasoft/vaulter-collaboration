<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Console;

use Illuminate\Console\Command;
use Override;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\Diagnostics\CollaborationDiagnostics;
use Vaulter\ValueObjects\Access\Actor;

/**
 * Inspect the collaboration backlog, leases, and optional per-node head state.
 */
#[Internal]
final class StatusCommand extends Command
{
    #[Override]
    protected $signature = 'vaulter:collaboration:status
        {--node= : Inspect one document node ID}
        {--limit=50 : Maximum pending heads to report}
        {--json : Output JSON}';

    #[Override]
    protected $description = 'Report collaboration room status, uncheckpointed backlog, and lease health.';

    public function handle(CollaborationDiagnostics $diagnostics): int
    {
        $node = $this->option('node');
        $json = $this->option('json') === true;

        if (is_string($node) && $node !== '') {
            $room = $diagnostics->forDocument(Actor::system('cli'), $node);
            if ($room === null) {
                $this->components->error(sprintf('Document node [%s] could not be found.', $node));

                return self::FAILURE;
            }

            if ($json) {
                $this->line(json_encode($room->toArray(), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));

                return self::SUCCESS;
            }

            $this->components->twoColumnDetail('Node', $room->nodeId);
            $this->components->twoColumnDetail('Document', $room->documentId);
            $this->components->twoColumnDetail('Generation', (string) $room->generation);
            $this->components->twoColumnDetail('Protocol / Profile', $room->protocol.' / '.$room->profile);
            $this->components->twoColumnDetail('Sequences (checkpoint / head)', $room->checkpointSeq.' / '.$room->headSeq);
            $this->components->twoColumnDetail('Checkpoint version', (string) $room->checkpointVersion);
            $this->components->twoColumnDetail('Pending updates', (string) $room->pendingUpdates);
            $this->components->twoColumnDetail('Tail bytes (decoded / wire)', $room->tailBytes.' / '.$room->tailWireBytes);
            $this->components->twoColumnDetail('Leased', $room->leased ? ($room->leaseOwner ?? 'yes') : 'no');
            if ($room->compactionRefusal !== null) {
                $this->components->twoColumnDetail('Compaction refusal', sprintf('%s through seq %d (%d times, last %s)',
                    $room->compactionRefusal, $room->refusedThroughSeq, $room->refusalCount, $room->refusedAt?->toIso8601ZuluString()));
            }
            $this->components->twoColumnDetail('Pending marker', $room->pending ? ('seq '.($room->markedThroughSequence ?? 0)) : 'settled');
            $this->components->twoColumnDetail('Draining', $room->draining ? 'yes' : 'no');

            return self::SUCCESS;
        }

        $limit = filter_var($this->option('limit'), FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => 500]]);
        if (!is_int($limit)) {
            $this->components->error('--limit takes a whole number between 1 and 500.');

            return self::INVALID;
        }

        $report = $diagnostics->pendingSummary(limit: $limit);
        if ($json) {
            $this->line(json_encode($report->toArray(), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));

            return self::SUCCESS;
        }

        $this->components->twoColumnDetail('Pending documents', (string) $report->totalPendingDocuments);
        $this->components->twoColumnDetail('Refused documents', (string) $report->refusedDocuments);
        $this->components->twoColumnDetail('Due for compaction', (string) $report->dueForCompactionCount);
        $this->components->twoColumnDetail('Total tail bytes (decoded / wire)', $report->totalTailBytes.' / '.$report->totalTailWireBytes);
        $this->components->twoColumnDetail('Oldest tail age (seconds)', $report->oldestTailAgeSeconds === null ? 'n/a' : (string) $report->oldestTailAgeSeconds);
        $this->components->twoColumnDetail('Leases (active / expired)', $report->activeLeasesCount.' / '.$report->expiredLeasesCount);
        $this->components->twoColumnDetail('Draining', $report->draining ? 'yes' : 'no');

        foreach ($report->items as $item) {
            $this->line(sprintf(
                '  document %s (gen %d, %s/%s): %d update(s), %d bytes%s%s',
                $item['document_id'],
                $item['generation'],
                $item['protocol'],
                $item['profile'],
                $item['pending_updates'],
                $item['tail_bytes'],
                $item['compaction_refusal'] === null ? '' : sprintf(' [%s through seq %d, %d times, last %s]',
                    $item['compaction_refusal'], $item['refused_through_seq'], $item['refusal_count'], $item['refused_at']),
                $item['lease_expired'] ? ' [lease expired]' : ($item['leased'] ? ' [leased]' : ''),
            ));
        }

        return self::SUCCESS;
    }
}
