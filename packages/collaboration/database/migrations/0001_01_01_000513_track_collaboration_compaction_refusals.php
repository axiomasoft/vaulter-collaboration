<?php

declare(strict_types=1);

use Illuminate\Database\Schema\Blueprint;
use Vaulter\Schema\VaulterMigration;

return new class extends VaulterMigration
{
    public function up(): void
    {
        $schema = $this->schema();
        $heads = $this->table('collaboration_heads');
        $schema->whenTableDoesntHaveColumn($heads, 'compaction_refusal', static fn (Blueprint $table) => $table->string('compaction_refusal', 64)->nullable());
        $schema->whenTableDoesntHaveColumn($heads, 'refused_at', static fn (Blueprint $table) => $table->timestampTz('refused_at', 6)->nullable());
        $schema->whenTableDoesntHaveColumn($heads, 'refusal_count', static fn (Blueprint $table) => $table->unsignedBigInteger('refusal_count')->default(0));
        $schema->whenTableDoesntHaveColumn($heads, 'refused_through_seq', static fn (Blueprint $table) => $table->unsignedBigInteger('refused_through_seq')->nullable());
        $schema->whenTableDoesntHaveColumn($heads, 'lease_refused', static fn (Blueprint $table) => $table->boolean('lease_refused')->default(false));
    }

    public function down(): void
    {
        $this->schema()->table($this->table('collaboration_heads'), static fn (Blueprint $table) => $table->dropColumn([
            'compaction_refusal', 'refused_at', 'refusal_count', 'refused_through_seq', 'lease_refused',
        ]));
    }
};
