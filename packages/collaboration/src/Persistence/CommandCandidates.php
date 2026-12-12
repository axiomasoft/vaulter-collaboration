<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Illuminate\Database\Query\Builder;
use Packman\Attributes\Internal;
use stdClass;
use Vaulter\Documents\State\LockedDocumentState;
use Vaulter\Support\Identity;

/** Primary reads only. A candidate conveys no write authority and never changes journal state. */
#[Internal]
final readonly class CommandCandidates
{
    public function __construct(private LogTables $tables) {}

    /**
     * @param  list<array{document: string, generation: int}> $selected
     * @return list<array{document: string, generation: int}>
     */
    public function page(array $selected, int $limit): array
    {
        $query = $this->running()->whereNotNull('document_id');
        foreach ($selected as $target) {
            $query->whereNot(static fn (Builder $query): Builder => $query
                ->where('document_id', Identity::key($target['document']))->where('generation', $target['generation']));
        }
        $rows = $query->selectRaw('document_id, generation, min(registered_at) as first_registered')
            ->groupBy('document_id', 'generation')->orderBy('first_registered')->orderBy('document_id')->orderBy('generation')
            ->limit($limit)->get();
        $page = [];
        foreach ($rows as $row) {
            $page[] = ['document' => Identity::stringify($row->document_id), 'generation' => LogTables::int($row->generation)];
        }

        return $page;
    }

    /** Caller holds the document lock. Equal registration times are resolved by command ID. */
    public function first(LockedDocumentState $doc): ?stdClass
    {
        return $this->running()->where('document_id', Identity::key($doc->documentId))
            ->where('generation', $doc->generation)->orderBy('registered_at')->orderBy('id')->first();
    }

    private function running(): Builder
    {
        return $this->tables->table('collaboration_commands')->useWritePdo()->where('state', 'running');
    }
}
