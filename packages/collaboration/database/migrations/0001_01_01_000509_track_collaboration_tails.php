<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Vaulter\Collaboration\Persistence\LogTables;
use Vaulter\Collaboration\Schema\CollaborationSchema;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Schema\VaulterMigration;

return new class extends VaulterMigration
{
    private const int PAGE = 100;

    public function up(): void
    {
        $helpers = app(SchemaHelpers::class);
        $heads = $helpers->table('collaboration_heads');
        $updates = $helpers->table('collaboration_updates');
        $schema = $helpers->schemaConnection();
        foreach (['tail_bytes', 'tail_wire_bytes'] as $column) {
            $schema->whenTableDoesntHaveColumn($heads, $column, static fn (Blueprint $table) => $helpers->counterColumn($table, $column));
        }
        foreach (['tail_oldest_at', 'tail_latest_at'] as $column) {
            $schema->whenTableDoesntHaveColumn($heads, $column, static fn (Blueprint $table) => $table->timestamp($column)->nullable());
        }
        $schema->whenTableDoesntHaveColumn($updates, 'payload_raw', static fn (Blueprint $table) => $table->boolean('payload_raw')->default(false));

        $this->backfill($helpers);

        $db = $helpers->dbConnection();
        if (in_array($db->getDriverName(), ['pgsql', 'sqlite'], true)) {
            $grammar = $db->getQueryGrammar();
            $headTable = $grammar->wrapTable($heads);
            // 000508 used these same scan names without the leading protocol column.
            $indexes = array_column($schema->getIndexes($heads), 'columns', 'name');
            foreach ([
                'drain_scan' => 'drain_requested_at IS NOT NULL AND retired_at IS NULL',
                'pending_scan' => 'head_seq > checkpoint_seq AND drain_requested_at IS NULL AND retired_at IS NULL',
            ] as $suffix => $predicate) {
                $name = $heads.'_'.$suffix;
                $index = $grammar->wrap($name);
                if (($indexes[$name] ?? null) === ['document_id', 'generation']) {
                    $db->statement("DROP INDEX {$index}");
                }
                $db->statement("CREATE INDEX IF NOT EXISTS {$index} ON {$headTable} (protocol, document_id, generation) WHERE {$predicate}");
            }
            $index = $grammar->wrap($heads.'_retired_scan');
            $db->statement("CREATE INDEX IF NOT EXISTS {$index} ON {$headTable} (retired_at, document_id, generation) WHERE retired_at IS NOT NULL");
        }
    }

    private function backfill(SchemaHelpers $helpers): void
    {
        $db = $helpers->dbConnection();
        $grammar = $db->getQueryGrammar();
        $heads = $helpers->table('collaboration_heads');
        $headTable = $grammar->wrapTable($heads);
        $updateTable = $grammar->wrapTable($helpers->table('collaboration_updates'));
        $driver = $db->getDriverName();
        [$bytes, $wireBytes] = LogTables::payloadLengths($driver);

        // A retry must also clear counters if an old writer checkpointed a previously backfilled head.
        // After the upgrade, checkpoint publication recomputes the remaining tail under the head lock.
        $after = null;
        do {
            $query = $db->table($heads)->useWritePdo()
                ->whereRaw('(head_seq > checkpoint_seq OR tail_bytes > 0 OR tail_wire_bytes > 0 OR tail_oldest_at IS NOT NULL OR tail_latest_at IS NOT NULL)')
                ->orderBy('document_id')->orderBy('generation')->limit(self::PAGE);
            if ($after !== null) {
                $query->where('document_id', '>=', $after[0])->whereRowValues(['document_id', 'generation'], '>', $after);
            }
            $page = $query->get(['document_id', 'generation']);
            if ($page->isEmpty()) {
                return;
            }
            $bindings = [];
            foreach ($page as $head) {
                $after = [$head->document_id, $head->generation];
                array_push($bindings, ...$after);
            }
            $keys = implode(', ', array_fill(0, $page->count(), '(?, ?)'));
            if (in_array($driver, ['pgsql', 'sqlite'], true)) {
                $keys = $driver === 'sqlite' ? 'VALUES '.$keys : $keys;
                $db->statement("UPDATE {$headTable} SET (tail_bytes, tail_wire_bytes, tail_oldest_at, tail_latest_at) = (
                    SELECT coalesce(sum({$bytes}), 0), coalesce(sum({$wireBytes}), 0), min(created_at), max(created_at)
                    FROM {$updateTable} AS u
                    WHERE u.document_id = {$headTable}.document_id AND u.generation = {$headTable}.generation
                        AND u.seq > {$headTable}.checkpoint_seq AND u.seq <= {$headTable}.head_seq
                ) WHERE (document_id, generation) IN ({$keys})", $bindings);
            } else {
                // Avoid a zero TIMESTAMP in MySQL's grouped result when a head has no surviving updates.
                $db->statement("UPDATE {$headTable} AS h JOIN (
                    SELECT head.document_id, head.generation, coalesce(sum({$bytes}), 0) AS bytes, coalesce(sum({$wireBytes}), 0) AS wire_bytes,
                        min(CAST(u.created_at AS DATETIME)) AS oldest_at, max(CAST(u.created_at AS DATETIME)) AS latest_at
                    FROM {$headTable} AS head LEFT JOIN {$updateTable} AS u
                        ON u.document_id = head.document_id AND u.generation = head.generation
                        AND u.seq > head.checkpoint_seq AND u.seq <= head.head_seq
                    WHERE (head.document_id, head.generation) IN ({$keys})
                    GROUP BY head.document_id, head.generation
                ) AS tail ON tail.document_id = h.document_id AND tail.generation = h.generation
                SET h.tail_bytes = tail.bytes, h.tail_wire_bytes = tail.wire_bytes,
                    h.tail_oldest_at = tail.oldest_at, h.tail_latest_at = tail.latest_at", $bindings);
            }
        } while ($page->count() === self::PAGE);
    }

    public function down(): void
    {
        $helpers = app(SchemaHelpers::class);
        $heads = $helpers->table('collaboration_heads');
        $updates = $helpers->table('collaboration_updates');
        $db = $helpers->dbConnection();
        $grammar = $db->getQueryGrammar();
        if (in_array($db->getDriverName(), ['pgsql', 'sqlite'], true)) {
            $db->statement('DROP INDEX IF EXISTS '.$grammar->wrap($heads.'_retired_scan'));
            $collaboration = app(CollaborationSchema::class);
            $collaboration->dropCompactionScanIndexes();
            $collaboration->indexCompactionScans();
        }
        if ($db->getDriverName() === 'pgsql') {
            $table = $grammar->wrapTable($updates);
            $db->statement("UPDATE {$table} SET payload = convert_to(replace(encode(payload, 'base64'), chr(10), ''), 'UTF8') WHERE payload_raw");
        }

        $schema = $helpers->schemaConnection();
        $schema->table($updates, static fn (Blueprint $table) => $table->dropColumn('payload_raw'));
        $schema->table($heads, static fn (Blueprint $table) => $table->dropColumn(['tail_bytes', 'tail_wire_bytes', 'tail_oldest_at', 'tail_latest_at']));
    }
};
