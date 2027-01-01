<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Console;

use Illuminate\Console\Command;
use Illuminate\Support\Carbon;
use Override;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Collaboration\Persistence\ReceiptRetention;
use Vaulter\Collaboration\Persistence\RetiredGenerations;

/**
 * Delete the update log, receipts and head of the closed collaboration generations past their grace: retired
 * longer ago than `hub.token_ttl` + the hub's retry horizon (10 s) + `retention.retired_generation_days`. Until then a
 * late retry of such a generation is refused with collaboration_epoch_mismatch. For current standard generations
 * prune only expired receipts covered by the checkpoint.
 *
 * First the heads of generations a document left while the module was off are retired (they start their grace now).
 * --dry-run reports the generations and receipts it would delete and changes nothing. Schedulable
 * (`vaulter-collaboration.schedule.collaboration_prune`).
 */
#[Internal]
final class PruneGenerationsCommand extends Command
{
    #[Override]
    protected $signature = 'vaulter:collaboration:prune
        {--dry-run : Report what would be pruned without deleting}';

    #[Override]
    protected $description = 'Prune closed collaboration generations and expired checkpointed receipts.';

    public function handle(RetiredGenerations $generations, ReceiptRetention $receipts, CollaborationOptions $config): int
    {
        $now = Carbon::now();
        $cutoff = $now->copy()->subSeconds($config->retiredGenerationGraceSeconds());
        $days = $config->receiptRetentionDays();
        // Avoid date arithmetic wrapping into the future for a window longer than the entire UUIDv7 epoch.
        $receiptCutoff = $days > intdiv($now->getTimestamp(), 86400)
            ? Carbon::createFromTimestamp(0)
            : $now->copy()->subDays($days)->startOfSecond();

        if ($this->option('dry-run') === true) {
            $due = $generations->countDue($cutoff);
            $this->components->info(sprintf('Would prune %d closed generation%s retired before %s.', $due, $due === 1 ? '' : 's', $cutoff->toDateTimeString()));
            $this->pruneReceipts($receipts, $receiptCutoff, dryRun: true);

            return self::SUCCESS;
        }

        $retired = $generations->retireLeft($now);
        $pruned = $generations->prune($cutoff);
        $this->components->info(sprintf(
            'Retired %d left generation%s; pruned %d closed generation%s retired before %s (%d update%s, %d receipt%s).',
            $retired,
            $retired === 1 ? '' : 's',
            $pruned['generations'],
            $pruned['generations'] === 1 ? '' : 's',
            $cutoff->toDateTimeString(),
            $pruned['updates'],
            $pruned['updates'] === 1 ? '' : 's',
            $pruned['receipts'],
            $pruned['receipts'] === 1 ? '' : 's',
        ));
        $this->pruneReceipts($receipts, $receiptCutoff, dryRun: false);

        return self::SUCCESS;
    }

    private function pruneReceipts(ReceiptRetention $receipts, Carbon $cutoff, bool $dryRun): void
    {
        $total = 0;
        foreach ($receipts->candidates($cutoff) as $head) {
            if ($dryRun) {
                $total += $receipts->countDue($head, $cutoff);

                continue;
            }
            do {
                $deleted = $receipts->pruneBatch($head, $cutoff);
                $total += $deleted;
            } while ($deleted === ReceiptRetention::BATCH_SIZE);
        }
        $this->components->info(sprintf(
            '%s %d checkpointed receipt%s committed before %s.',
            $dryRun ? 'Would prune' : 'Pruned', $total, $total === 1 ? '' : 's', $cutoff->toDateTimeString(),
        ));
    }
}
