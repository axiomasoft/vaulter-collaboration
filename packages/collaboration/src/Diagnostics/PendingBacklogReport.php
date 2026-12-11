<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Diagnostics;

use Packman\Attributes\Api;

/**
 * Aggregated backlog summary across open collaboration heads.
 */
#[Api]
final readonly class PendingBacklogReport
{
    /**
     * @param list<array{
     *     document_id: string,
     *     generation: int,
     *     protocol: string,
     *     profile: string,
     *     pending_updates: int,
     *     tail_bytes: int,
     *     tail_wire_bytes: int,
     *     tail_oldest_at: string|null,
     *     drain_requested_at: string|null,
     *     leased: bool,
     *     lease_expired: bool,
     *     due: bool
     * }> $items
     */
    public function __construct(
        public int $totalPendingDocuments,
        public int $dueForCompactionCount,
        public int $totalTailBytes,
        public int $totalTailWireBytes,
        public ?int $oldestTailAgeSeconds,
        public int $activeLeasesCount,
        public int $expiredLeasesCount,
        public bool $draining,
        public array $items = [],
    ) {}

    /**
     * @return array{
     *     total_pending_documents: int,
     *     due_for_compaction_count: int,
     *     total_tail_bytes: int,
     *     total_tail_wire_bytes: int,
     *     oldest_tail_age_seconds: int|null,
     *     active_leases_count: int,
     *     expired_leases_count: int,
     *     draining: bool,
     *     items: list<array{
     *         document_id: string,
     *         generation: int,
     *         protocol: string,
     *         profile: string,
     *         pending_updates: int,
     *         tail_bytes: int,
     *         tail_wire_bytes: int,
     *         tail_oldest_at: string|null,
     *         drain_requested_at: string|null,
     *         leased: bool,
     *         lease_expired: bool,
     *         due: bool
     *     }>
     * }
     */
    public function toArray(): array
    {
        return [
            'total_pending_documents' => $this->totalPendingDocuments,
            'due_for_compaction_count' => $this->dueForCompactionCount,
            'total_tail_bytes' => $this->totalTailBytes,
            'total_tail_wire_bytes' => $this->totalTailWireBytes,
            'oldest_tail_age_seconds' => $this->oldestTailAgeSeconds,
            'active_leases_count' => $this->activeLeasesCount,
            'expired_leases_count' => $this->expiredLeasesCount,
            'draining' => $this->draining,
            'items' => $this->items,
        ];
    }
}
