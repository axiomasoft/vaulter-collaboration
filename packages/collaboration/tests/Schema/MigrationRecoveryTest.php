<?php

declare(strict_types=1);

use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Database\QueryException;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Foundation\Testing\DatabaseMigrations;
use Illuminate\Support\Str;
use Vaulter\Collaboration\Tests\Collaboration\CollaborationEnabledTestCase;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Schema\VaulterMigration;

// MySQL commits DDL implicitly, so these tests need their own schema outside a test transaction.
uses(CollaborationEnabledTestCase::class, DatabaseMigrations::class);

/** @return array{Closure(): mixed, Closure(): mixed, bool} */
function collaborationMigrationSteps(string $file): array
{
    $migration = require __DIR__.'/../../database/migrations/'.$file;
    if (!$migration instanceof VaulterMigration || !method_exists($migration, 'up') || !method_exists($migration, 'down')) {
        throw new LogicException('Expected a reversible collaboration migration.');
    }

    return [$migration->up(...), $migration->down(...), $migration->withinTransaction];
}

it('resumes strict room creation between CREATE TABLE and its remaining keys', function (): void {
    [$up, $down] = collaborationMigrationSteps('0001_01_01_000506_add_strict_collaboration_rooms.php');
    $helpers = app(SchemaHelpers::class);
    $schema = $helpers->schemaConnection();
    $commands = $helpers->table('collaboration_commands');
    $clients = $helpers->table('collaboration_client_ids');
    $indexes = $schema->getIndexListing($commands);
    $down();

    $interrupt = true;
    $helpers->dbConnection()->listen(static function (QueryExecuted $query) use ($commands, &$interrupt): void {
        if ($interrupt && str_starts_with(strtolower($query->sql), 'create table') && str_contains($query->sql, $commands)) {
            $interrupt = false;
            throw new RuntimeException('Interrupted after CREATE TABLE');
        }
    });
    expect($up)->toThrow(RuntimeException::class, 'Interrupted after CREATE TABLE')
        ->and($schema->hasTable($commands))->toBeTrue()
        ->and($schema->hasIndex($commands, $commands.'_scope'))->toBeFalse();

    $up();
    $up();
    expect($schema->getIndexListing($commands))->toEqualCanonicalizing($indexes)
        ->and($schema->getForeignKeys($commands))->toHaveCount(1)
        ->and($schema->hasIndex($clients, $clients.'_session'))->toBeTrue();
});

it('resumes a partial tail migration and recomputes only the uncheckpointed bytes across generation pages', function (): void {
    Hub::configure();
    $document = Hub::aggregate(Hub::document())->getKey();
    [$up, $down] = collaborationMigrationSteps('0001_01_01_000509_track_collaboration_tails.php');
    $helpers = app(SchemaHelpers::class);
    $schema = $helpers->schemaConnection();
    $db = $helpers->dbConnection();
    $heads = $helpers->table('collaboration_heads');
    $updates = $helpers->table('collaboration_updates');
    $scan = $heads.'_pending_scan';
    $down();
    if (in_array($db->getDriverName(), ['pgsql', 'sqlite'], true)) {
        expect(array_column($schema->getIndexes($heads), 'columns', 'name')[$scan])->toBe(['document_id', 'generation']);
    }
    $schema->table($heads, static fn (Blueprint $table) => $helpers->counterColumn($table, 'tail_bytes'));

    $rows = $payloads = [];
    foreach (range(1, 101) as $generation) {
        $rows[] = ['document_id' => $document, 'generation' => $generation, 'head_seq' => $generation === 101 ? 3 : 2,
            'checkpoint_seq' => 1, 'tail_bytes' => 99];
        foreach ($generation === 101 ? [1, 2, 3, 4] : [2] as $seq) {
            $payload = $seq === 3 ? 'four' : 'ab';
            $payloads[] = ['document_id' => $document, 'generation' => $generation, 'seq' => $seq,
                'update_id' => (string) Str::uuid(), 'payload' => base64_encode($payload), 'sha256' => hash('sha256', $payload),
                'created_at' => '2026-01-0'.$seq.' 00:00:00'];
        }
    }
    // An old writer checkpointed this head after a previous backfill.
    $rows[] = ['document_id' => $document, 'generation' => 102, 'head_seq' => 1, 'checkpoint_seq' => 1, 'tail_bytes' => 99];
    $db->table($heads)->insert($rows);
    $db->table($updates)->insert($payloads);

    $interrupt = true;
    $db->listen(static function (QueryExecuted $query) use ($heads, &$interrupt): void {
        if ($interrupt && str_starts_with(strtolower($query->sql), 'update ') && str_contains($query->sql, $heads)) {
            $interrupt = false;
            throw new RuntimeException('Interrupted after first page');
        }
    });
    expect($up)->toThrow(RuntimeException::class, 'Interrupted after first page')
        ->and($db->table($heads)->where('tail_bytes', 99)->count())->toBe(2);

    $up();
    $up();
    if (in_array($db->getDriverName(), ['pgsql', 'sqlite'], true)) {
        expect(array_column($schema->getIndexes($heads), 'columns', 'name')[$scan])->toBe(['protocol', 'document_id', 'generation']);
    }
    expect($db->table($heads)->where('tail_bytes', 2)->where('tail_wire_bytes', 4)->count())->toBe(100)
        ->and($db->table($heads)->where('generation', 101)->where('tail_bytes', 6)->where('tail_wire_bytes', 12)
            ->where('tail_oldest_at', '2026-01-02 00:00:00')->where('tail_latest_at', '2026-01-03 00:00:00')->exists())->toBeTrue()
        ->and($db->table($heads)->where('generation', 102)->where('tail_bytes', 0)->where('tail_wire_bytes', 0)
            ->whereNull('tail_oldest_at')->whereNull('tail_latest_at')->exists())->toBeTrue();

    $down();
    expect($schema->hasColumn($updates, 'payload_raw'))->toBeFalse()
        ->and($schema->hasColumn($heads, 'tail_bytes'))->toBeFalse();
    $up();
});

it('allows rollback of an unused receipt floor and refuses to discard replay protection after pruning', function (): void {
    Hub::configure();
    [$up, $down] = collaborationMigrationSteps('0001_01_01_000510_bound_collaboration_receipts.php');
    $helpers = app(SchemaHelpers::class);
    $schema = $helpers->schemaConnection();
    $heads = $helpers->table('collaboration_heads');
    $rows = $helpers->dbConnection()->table($heads);
    $rows->insert(['document_id' => Hub::aggregate(Hub::document())->getKey(), 'generation' => 0]);

    $down();
    expect($schema->hasColumn($heads, 'receipt_floor'))->toBeFalse();
    $up();
    $up();
    $rows->update(['receipt_floor' => '018bcfe5-6800']);
    expect($down)->toThrow(RuntimeException::class, 'Cannot drop receipt_floor')
        ->and($rows->value('receipt_floor'))->toBe('018bcfe5-6800');
    $rows->delete();
});

it('builds the pruning index independently and resumes an interrupted concurrent build', function (): void {
    [$up, $down, $transactional] = collaborationMigrationSteps('0001_01_01_000511_index_collaboration_receipt_pruning.php');
    expect($transactional)->toBeFalse();
    [$upFloor, $downFloor] = collaborationMigrationSteps('0001_01_01_000510_bound_collaboration_receipts.php');
    $helpers = app(SchemaHelpers::class);
    $db = $helpers->dbConnection();
    $schema = $helpers->schemaConnection();
    $receipts = $helpers->table('collaboration_receipts');
    $name = $receipts.'_prune';
    $down();
    $down();
    $downFloor();
    $upFloor();
    expect($schema->hasIndex($receipts, $name))->toBeFalse();

    if ($db->getDriverName() === 'pgsql') {
        Hub::configure();
        $db->table($receipts)->insert([
            'document_id' => Hub::aggregate(Hub::document())->getKey(), 'generation' => 0,
            'update_id' => (string) Str::uuid(), 'seq' => 1, 'sha256' => hash('sha256', 'seed'),
        ]);
        $table = $db->getQueryGrammar()->wrapTable($receipts);
        $index = $db->getQueryGrammar()->wrap($name);
        // Fail during the scan, after PostgreSQL has committed the new index's catalog entry.
        expect(fn (): bool => $db->statement("CREATE INDEX CONCURRENTLY {$index} ON {$table} ((1 / (seq - seq)))"))
            ->toThrow(QueryException::class, 'division by zero')
            ->and($db->selectOne('SELECT 1 FROM pg_index WHERE indexrelid = to_regclass(?) AND NOT indisvalid', [$index]))->not->toBeNull();
    }

    $up();
    $up();
    expect(array_column($schema->getIndexes($receipts), 'columns', 'name')[$name])
        ->toBe(['document_id', 'generation', 'committed_at', 'seq']);
});
