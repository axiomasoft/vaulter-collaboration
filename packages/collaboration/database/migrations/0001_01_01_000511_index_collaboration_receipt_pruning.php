<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Vaulter\Schema\VaulterMigration;

return new class extends VaulterMigration
{
    #[Override]
    public $withinTransaction = false;

    public function up(): void
    {
        $receipts = $this->table('collaboration_receipts');
        $name = $receipts.'_prune';
        $db = $this->db();
        if ($db->getDriverName() === 'pgsql') {
            $grammar = $db->getQueryGrammar();
            $table = $grammar->wrapTable($receipts);
            $index = $grammar->wrap($name);
            // A failed concurrent build can leave an invalid index that IF NOT EXISTS would skip.
            if ($this->indexValid($table, $index) === false) {
                $db->statement("DROP INDEX CONCURRENTLY IF EXISTS {$index}");
            }
            $db->statement("CREATE INDEX CONCURRENTLY IF NOT EXISTS {$index} ON {$table} (document_id, generation, committed_at, seq)");
            if ($this->indexValid($table, $index) !== true) {
                throw new RuntimeException("Receipt pruning index {$name} is missing or invalid on {$receipts}.");
            }

            return;
        }

        if (!$this->schema()->hasIndex($receipts, $name)) {
            $this->schema()->table($receipts, static fn (Blueprint $table) => $table->index(['document_id', 'generation', 'committed_at', 'seq'], $name));
        }
    }

    public function down(): void
    {
        $receipts = $this->table('collaboration_receipts');
        $name = $receipts.'_prune';
        $db = $this->db();
        if ($db->getDriverName() === 'pgsql') {
            $grammar = $db->getQueryGrammar();
            $index = $grammar->wrap($name);
            if ($this->indexValid($grammar->wrapTable($receipts), $index) !== null) {
                $concurrent = $db->transactionLevel() === 0 ? 'CONCURRENTLY ' : '';
                $db->statement("DROP INDEX {$concurrent}IF EXISTS {$index}");
            }

            return;
        }

        if ($this->schema()->hasIndex($receipts, $name)) {
            $this->schema()->table($receipts, static fn (Blueprint $table) => $table->dropIndex($name));
        }
    }

    private function indexValid(string $table, string $index): ?bool
    {
        $valid = $this->db()->scalar(
            'SELECT indisvalid::int FROM pg_catalog.pg_index WHERE indrelid = ?::regclass AND indexrelid = to_regclass(?)',
            [$table, $index], useReadPdo: false,
        );

        return $valid === null ? null : (bool) $valid;
    }
};
