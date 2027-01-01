<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Console;

use DomainException;
use Illuminate\Console\Command;
use Override;
use Packman\Attributes\Internal;
use Throwable;
use Vaulter\Collaboration\Persistence\RefusedRecovery;

#[Internal]
final class RecoverRefusedCommand extends Command
{
    #[Override]
    protected $signature = 'vaulter:collaboration:recover-refused
        {document : Document aggregate ID from collaboration status}
        {--generation= : Expected generation}
        {--through= : Expected refused head sequence}
        {--export= : New absolute local path for the sensitive raw log}
        {--operator= : Operator or incident identifier for audit}
        {--discard-pending : After export, discard ALL pending edits and restore the last settled state}';

    #[Override]
    protected $description = 'Export a projection refusal. Only --discard-pending closes the generation and restores the settled revision.';

    public function handle(RefusedRecovery $recovery): int
    {
        $document = $this->argument('document');
        $generation = filter_var($this->option('generation'), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        $through = filter_var($this->option('through'), FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
        $path = $this->option('export');
        $operator = $this->option('operator');
        if (!is_string($document) || $document === '' || !is_int($generation) || !is_int($through)
            || !is_string($path) || !str_starts_with($path, DIRECTORY_SEPARATOR)
            || !is_string($operator) || preg_match('/\A[a-zA-Z0-9._@-]{1,48}\z/', $operator) !== 1) {
            $this->components->error('Supply a document ID, --generation, --through, absolute --export path and --operator (1–48 letters, digits or ._@-).');

            return self::INVALID;
        }

        try {
            $next = $recovery->run($document, $generation, $through, $path, $operator, $this->option('discard-pending') === true);
        } catch (Throwable $error) {
            // Driver exceptions may include bound document content or the raw log.
            $this->components->error($error instanceof DomainException ? $error->getMessage()
                : sprintf('Recovery failed (%s). Check collaboration status and the audit log before retrying.', $error::class));

            return self::FAILURE;
        }
        $this->components->info($next === null
            ? 'Export complete. Pending edits are unchanged.'
            : sprintf('Export complete. Restored the settled revision in generation %d. Pending edits were discarded.', $next));

        return self::SUCCESS;
    }
}
