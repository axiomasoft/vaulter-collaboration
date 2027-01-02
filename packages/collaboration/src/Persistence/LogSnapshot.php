<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Persistence;

use Packman\Attributes\Api;
use Packman\Attributes\Internal;
use Vaulter\Documents\State\CollaborationStateBinding;

/**
 * What a hub replays a room from (protocol 2 load), read under the document and head locks so the parts agree: the
 * document's binary checkpoint (null before the first one), the log sequence it covers (C), the head (H) and the
 * committed updates (C, H] in order, their payload base64 as stored. The type, schema version and stored JSON come from
 * the same locked row as the state version, so a seed before the first checkpoint matches the version it is reported with.
 * Incremental reads at or beyond C omit both the JSON and the binary checkpoint and return only the requested tail.
 */
#[Api]
final readonly class LogSnapshot
{
    /**
     * @param array<string, mixed>|null                                                  $content
     * @param list<array{seq: int, update_id: string, payload: string, sha256?: string}> $tail
     */
    public function __construct(
        public string $documentId,
        public int $generation,
        public int $stateVersion,
        public string $type,
        public int $schemaVersion,
        public ?array $content,
        public ?string $checkpoint,
        public int $checkpointSeq,
        public int $headSeq,
        public array $tail,
        public CollaborationStateBinding $binding,
        public string $profile = 'standard',
    ) {}

    /** @return array{generation: int, state_version: int, type: string, schema_version: int, protocol: string, state_format: string, checkpoint_seq: int, head_seq: int, checkpoint: string|null, content: array<string, mixed>|null, tail: list<array{seq: int, update_id: string, payload: string, sha256?: string}>, profile?: string, document_id?: string} */
    #[Internal]
    public function toHubPayload(bool $includeDocumentId = false): array
    {
        $payload = [
            'generation' => $this->generation,
            'schema_version' => $this->binding->schemaVersion,
            'protocol' => $this->binding->protocol,
            'state_format' => $this->binding->stateFormat,
            'type' => $this->type,
            'state_version' => $this->stateVersion,
            'checkpoint' => $this->checkpoint === null ? null : base64_encode($this->checkpoint),
            'checkpoint_seq' => $this->checkpointSeq,
            'head_seq' => $this->headSeq,
            'content' => $this->checkpoint === null ? $this->content : null,
            'tail' => $this->tail,
        ];
        if ($this->profile === 'strict') {
            $payload['profile'] = 'strict';
            if ($includeDocumentId) {
                $payload['document_id'] = $this->documentId;
            }
        }

        return $payload;
    }
}
