<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Vaulter\Schema\VaulterMigration;

return new class extends VaulterMigration
{
    public function up(): void
    {
        $this->schema()->whenTableDoesntHaveColumn($this->table('collaboration_receipts'), 'review_pins',
            static fn (Blueprint $table) => $table->json('review_pins')->nullable());
    }

    public function down(): void
    {
        $this->schema()->table($this->table('collaboration_receipts'), static fn (Blueprint $table) => $table->dropColumn('review_pins'));
    }
};
