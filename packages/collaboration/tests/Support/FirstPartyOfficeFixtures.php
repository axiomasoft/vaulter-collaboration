<?php

declare(strict_types=1);

namespace Vaulter\Documents\Fixtures;

use Vaulter\Collaboration\Contracts\YjsDocumentTypeExtension;
use Vaulter\Documents\Content\OpaqueContent;
use Vaulter\Documents\Content\OpaqueJsonCodec;
use Vaulter\Documents\Contracts\DocumentCodec;
use Vaulter\Documents\Contracts\DocumentContent;
use Vaulter\Documents\Contracts\DocumentType;
use Vaulter\Documents\Contracts\SupportsCollaboration;
use Vaulter\Documents\Data\Types\DocumentFeatures;
use Vaulter\Documents\Data\Types\DocumentViewer;

/** Test-only first-party Office Yjs document extension fixture. */
final readonly class OfficeYjsExtensionFixture implements YjsDocumentTypeExtension
{
    /**
     * @param list<int>    $versions
     * @param list<string> $formats
     */
    public function __construct(
        private string $type,
        private array $versions = [1],
        private array $formats = ['yjs-update-v2'],
        private bool $strict = true,
    ) {}

    public function documentType(): string
    {
        return $this->type;
    }

    public function schemaVersions(): array
    {
        return $this->versions;
    }

    public function stateFormats(): array
    {
        return $this->formats;
    }

    public function requiresStrictProfile(): bool
    {
        return $this->strict;
    }
}

/** Test-only first-party Slides Yjs extension for Packman slot contribution tests. */
final readonly class SlidesYjsExtensionFixture implements YjsDocumentTypeExtension
{
    public function documentType(): string
    {
        return 'vaulter/slides';
    }

    public function schemaVersions(): array
    {
        return [1];
    }

    public function stateFormats(): array
    {
        return ['yjs-update-v2'];
    }

    public function requiresStrictProfile(): bool
    {
        return true;
    }
}

/** Test-only first-party Slides document type fixture implementing SupportsCollaboration. */
final readonly class SlidesDocumentTypeFixture implements DocumentType, SupportsCollaboration
{
    public function key(): string
    {
        return 'vaulter/slides';
    }

    public function label(): string
    {
        return 'Slides';
    }

    public function schemaVersion(): int
    {
        return 1;
    }

    public function codec(): DocumentCodec
    {
        return new OpaqueJsonCodec(maxSizeBytes: 65536);
    }

    public function defaultContent(): DocumentContent
    {
        return OpaqueContent::fromArray(['slides' => []]);
    }

    public function viewer(): DocumentViewer
    {
        return new DocumentViewer(key: 'vaulter/slides');
    }

    public function features(): DocumentFeatures
    {
        return new DocumentFeatures(editable: true, previewable: true, downloadable: true);
    }

    public function collaborationProtocol(): string
    {
        return 'yjs';
    }

    public function collaborationStateFormat(): string
    {
        return 'yjs-update-v2';
    }

    public function projectFromState(string $state): ?DocumentContent
    {
        return null;
    }
}
