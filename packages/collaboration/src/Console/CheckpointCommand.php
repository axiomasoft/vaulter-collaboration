<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Console;

use Illuminate\Console\Command;
use Override;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\Diagnostics\CollaborationDiagnostics;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Documents\Exceptions\NotADocumentException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\ValueObjects\Access\Actor;

/**
 * Flush one collaborative document generation to a durable checkpoint through the hub.
 */
#[Internal]
final class CheckpointCommand extends Command
{
    #[Override]
    protected $signature = 'vaulter:collaboration:checkpoint
        {node : Document node ID to checkpoint}
        {--deadline=30 : Seconds to wait for the hub to checkpoint the document}
        {--json : Output JSON}';

    #[Override]
    protected $description = 'Request an immediate hub compaction checkpoint for a single collaborative document.';

    public function handle(CollaborationDiagnostics $diagnostics, VaulterDatabase $database): int
    {
        $deadline = filter_var($this->option('deadline'), FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);
        if (!is_int($deadline)) {
            $this->components->error('--deadline takes a whole number of seconds, at least 1.');

            return self::INVALID;
        }

        if ($database->connection()->transactionLevel() > 0) {
            $this->components->error('The checkpoint flush waits for the hub and cannot run inside a database transaction.');

            return self::FAILURE;
        }

        $nodeArg = $this->argument('node');
        if (!is_string($nodeArg) || trim($nodeArg) === '') {
            $this->components->error('The node argument must name a document node ID.');

            return self::INVALID;
        }

        try {
            $result = $diagnostics->flushDocument(Actor::system('cli'), $nodeArg, $deadline);
        } catch (NodeNotFoundException|NotADocumentException $exception) {
            $this->components->error($exception->getMessage());

            return self::FAILURE;
        }

        if ($this->option('json') === true) {
            $this->line(json_encode($result->toArray(), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));

            return $result->settled ? self::SUCCESS : self::FAILURE;
        }

        if ($result->settled) {
            $this->components->info(sprintf(
                'Document %s generation %d is settled at checkpoint version %d (%s).',
                $result->nodeId,
                $result->generation,
                $result->checkpointVersion,
                $result->reason,
            ));

            return self::SUCCESS;
        }

        $this->components->error(sprintf(
            'Document %s generation %d still has pending edits through sequence %d after %ds.',
            $result->nodeId,
            $result->generation,
            $result->markedThroughSequence ?? 0,
            $result->deadlineSeconds,
        ));

        return self::FAILURE;
    }
}
