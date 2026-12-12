<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Diagnostics;

use Illuminate\Contracts\Cache\Factory;
use Illuminate\Support\Carbon;
use Illuminate\Support\Str;
use LogicException;
use Packman\Attributes\Api;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Database\VaulterDatabase;
use Vaulter\Drive\Enums\Access\Ability;
use Vaulter\Drive\Exceptions\Access\PermissionDeniedException;
use Vaulter\Drive\Exceptions\Nodes\NodeNotFoundException;
use Vaulter\Drive\Facades\Vaulter;
use Vaulter\Exceptions\Access\MissingActorException;
use Vaulter\ValueObjects\Access\Actor;

/**
 * Minimal, per-document host projection. The host checks its operator role before calling this API.
 * The current document lock serializes changes to one shared handoff record. No lock spans a drain.
 *
 * @phpstan-type Card array<string, string|int|bool|null>
 */
#[Api]
final readonly class CheckpointMonitor
{
    #[Internal]
    public function __construct(
        private CollaborationDiagnostics $diagnostics,
        private VaulterDatabase $database,
        private Factory $cache,
        private CollaborationOptions $config,
    ) {}

    /**
     * The same filtered projection for the operator panel and its export.
     *
     * @param  iterable<int|string> $nodes
     * @return list<Card>
     */
    public function cards(Actor $actor, iterable $nodes): array
    {
        $cards = [];
        foreach ($nodes as $node) {
            $card = $this->card($actor, $node);
            if ($card !== null) {
                $cards[] = $card;
            }
        }

        return $cards;
    }

    /**
     * Call once without an ID to begin. Supply the original ID to resume or take over.
     * A stale ID cannot start another request, including after a generation change.
     *
     * @return Card
     */
    public function request(Actor $actor, int|string $node, ?string $requestId = null, int $deadlineSeconds = 1): array
    {
        if ($this->database->connection()->transactionLevel() !== 0) {
            throw new LogicException('A checkpoint request must run outside a transaction.');
        }
        $card = $this->card($actor, $node, true, $requestId) ?? throw NodeNotFoundException::forId($node);
        if (!in_array($card['state'], ['waiting', 'stalled'], true)) {
            return $card;
        }
        $this->diagnostics->flushGeneration($actor, $node, (int) $card['generation'], $deadlineSeconds);

        // A later tail may already have its own ticket by the time the wait resolves.
        return $this->card($actor, $node, requestId: (string) $card['request_id']) ?? throw NodeNotFoundException::forId($node);
    }

    /** @return Card|null */
    private function card(Actor $actor, int|string $node, bool $claim = false, ?string $requestId = null): ?array
    {
        $user = $actor->authorizable() ?? throw MissingActorException::required();

        return $this->database->transaction(function () use ($actor, $user, $node, $claim, $requestId): ?array {
            $room = $this->diagnostics->forDocument($actor, $node);
            if ($room === null || $room->driveId === null) {
                return null;
            }
            if ($claim) {
                $drive = Vaulter::findDriveById($room->driveId) ?? throw NodeNotFoundException::forId($node);
                if (!($drive->actingAs($user)->nodes()->abilities($node)->flags[Ability::Edit->value] ?? false)) {
                    throw PermissionDeniedException::forAbility(Ability::Edit->value);
                }
            }

            $store = $this->cache->store($this->config->drainCacheStore());
            $key = 'vaulter:collaboration:checkpoint:'.hash('sha256', json_encode([
                $room->tenantId, $room->driveId, $room->documentId, $room->nodeId,
            ], JSON_THROW_ON_ERROR));
            $savedRaw = $store->get($key);
            $saved = self::ticketFromCache($savedRaw);
            $now = Carbon::now()->getTimestamp();
            if ($requestId !== null && ($saved['id'] ?? null) !== $requestId) {
                throw new LogicException('Unknown checkpoint request. Refresh the operator card.');
            }
            $ticket = $saved;
            $same = $ticket !== null && $ticket['generation'] === $room->generation;
            $waiting = $same && $ticket['through'] > $room->checkpointSeq;
            if ($claim && $requestId === null && !$waiting && $room->pendingUpdates > 0) {
                $ticket = [
                    'id' => (string) Str::uuid(), 'started' => $now, 'progress' => $now,
                    'generation' => $room->generation, 'through' => $room->headSeq, 'checkpoint' => $room->checkpointSeq,
                    'owner' => (string) $actor->ref()->id,
                ];
                $same = true;
                $waiting = true;
            }
            if (!$same && $ticket !== null) {
                $ticket['finished'] ??= $now;
            }
            if ($same && !isset($ticket['finished']) && $ticket['checkpoint'] < $room->checkpointSeq) {
                $ticket['checkpoint'] = $room->checkpointSeq;
                $ticket['progress'] = $now;
                if (!$waiting) {
                    $ticket['finished'] = $now;
                }
            }
            if ($claim && $waiting && $requestId !== null) {
                $ticket['owner'] = (string) $actor->ref()->id;
            }
            if ($ticket !== $saved && !$store->forever($key, $ticket)) {
                throw new LogicException('The shared checkpoint handoff store is unavailable.');
            }

            $state = match (true) {
                $ticket === null => $room->pendingUpdates > 0 ? 'pending' : 'idle',
                !$same => 'generation_changed',
                !$waiting => 'covered',
                $now - $ticket['progress'] >= $this->config->restoreDeadline() => 'stalled',
                default => 'waiting',
            };

            return [
                'node_id' => $room->nodeId,
                'generation' => $room->generation,
                'confirmed_sequence' => $room->headSeq,
                'checkpoint_sequence' => $room->checkpointSeq,
                'oldest_seconds' => $room->tailOldestAt === null ? null : max(0, $now - $room->tailOldestAt->getTimestamp()),
                'draining' => $room->draining,
                'state' => $state,
                'request_id' => $ticket['id'] ?? null,
                'requested_generation' => $ticket['generation'] ?? null,
                'requested_sequence' => $ticket['through'] ?? null,
                'waiting_seconds' => $ticket === null ? 0 : max(0, ($ticket['finished'] ?? $now) - $ticket['started']),
                'operator_id' => $ticket['owner'] ?? null,
            ];
        });
    }

    /**
     * @return array{id: string, started: int, progress: int, generation: int, through: int, checkpoint: int, owner: string, finished?: int}|null
     */
    private static function ticketFromCache(mixed $raw): ?array
    {
        if (!is_array($raw)
            || !is_string($raw['id'] ?? null)
            || !is_int($raw['started'] ?? null)
            || !is_int($raw['progress'] ?? null)
            || !is_int($raw['generation'] ?? null)
            || !is_int($raw['through'] ?? null)
            || !is_int($raw['checkpoint'] ?? null)
            || !is_string($raw['owner'] ?? null)) {
            return null;
        }
        $ticket = [
            'id' => $raw['id'],
            'started' => $raw['started'],
            'progress' => $raw['progress'],
            'generation' => $raw['generation'],
            'through' => $raw['through'],
            'checkpoint' => $raw['checkpoint'],
            'owner' => $raw['owner'],
        ];
        if (is_int($raw['finished'] ?? null)) {
            $ticket['finished'] = $raw['finished'];
        }

        return $ticket;
    }
}
