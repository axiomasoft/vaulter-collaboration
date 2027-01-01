<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Schema\VaulterMigration;

return new class extends VaulterMigration
{
    public function up(): void
    {
        $helpers = app(SchemaHelpers::class);
        $schema = $helpers->schemaConnection();
        $heads = $helpers->table('collaboration_heads');
        // The first 13 characters of a UUIDv7 encode its 48-bit millisecond timestamp.
        $schema->whenTableDoesntHaveColumn($heads, 'receipt_floor', static fn (Blueprint $table) => $table->char('receipt_floor', 13)->nullable());
    }

    public function down(): void
    {
        $helpers = app(SchemaHelpers::class);
        $heads = $helpers->table('collaboration_heads');
        $db = $helpers->dbConnection();
        if ($db->getDriverName() === 'pgsql' && $db->transactionLevel() > 0) {
            // Exclude a concurrent first prune between the check and the column drop.
            $db->statement('LOCK TABLE '.$db->getQueryGrammar()->wrapTable($heads).' IN SHARE ROW EXCLUSIVE MODE');
        }
        if ($db->table($heads)->useWritePdo()->whereNotNull('receipt_floor')->exists()) {
            throw new RuntimeException('Cannot drop receipt_floor after pruning receipts. An in-place rollback would allow replay of expired updates.');
        }
        $helpers->schemaConnection()->table($heads, static fn (Blueprint $table) => $table->dropColumn('receipt_floor'));
    }
};
