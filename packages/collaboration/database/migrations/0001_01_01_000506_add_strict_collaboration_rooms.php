<?php

declare(strict_types=1);

use Vaulter\Collaboration\Schema\CollaborationSchema;
use Vaulter\Collaboration\Schema\StrictRoomSchema;
use Vaulter\Schema\SchemaHelpers;
use Vaulter\Schema\VaulterMigration;

return new class extends VaulterMigration
{
    public function up(): void
    {
        $rooms = app(StrictRoomSchema::class);
        $schema = app(SchemaHelpers::class)->schemaConnection();
        $rooms->addOwnership();
        foreach ([
            'collaboration_client_ids' => $rooms->clientIdKeys(...),
            'collaboration_commands' => $rooms->commandKeys(...),
        ] as $entity => $keys) {
            $table = $this->table($entity);
            if ($schema->hasTable($table)) {
                // Laravel can issue several ALTER TABLE statements after CREATE TABLE has committed.
                $schema->table($table, $keys);
            } else {
                app(CollaborationSchema::class)->create($entity);
            }
        }
        $rooms->indexCommands();
    }

    public function down(): void
    {
        app(CollaborationSchema::class)->drop('collaboration_commands');
        app(CollaborationSchema::class)->drop('collaboration_client_ids');
        app(StrictRoomSchema::class)->dropOwnership();
    }
};
