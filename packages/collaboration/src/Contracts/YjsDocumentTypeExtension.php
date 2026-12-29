<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Contracts;

use Packman\Attributes\Spi;
use Packman\Attributes\SpiKind;
use Vaulter\Collaboration\CollaborationModule;
use Vaulter\Collaboration\FirstPartyYjsTypeRegistry;

/**
 * First-party Vaulter Office document type extension for Path A (`yjs/2`) live rooms.
 *
 * Modules such as `vaulter/slides`, `vaulter/board`, and `vaulter/html` implement this contract
 * and register it through the {@see CollaborationModule} slot
 * (`YjsDocumentTypeExtension::class`), container tag
 * ({@see FirstPartyYjsTypeRegistry::TAG}), or directly on
 * {@see FirstPartyYjsTypeRegistry}. Unregistered `vaulter/*` types remain
 * rejected by default.
 */
#[Spi(kind: SpiKind::Implement, since: '1.0')]
interface YjsDocumentTypeExtension
{
    /** First-party `vaulter/*` document type key (e.g. `vaulter/slides`, `vaulter/board`, `vaulter/html`). */
    public function documentType(): string;

    /**
     * Supported document schema versions (nonempty list of distinct positive safe integers).
     *
     * @return list<int>
     */
    public function schemaVersions(): array;

    /**
     * Supported Yjs state formats (nonempty list from `yjs-update-v1`, `yjs-update-v2`; strict codecs require `yjs-update-v2`).
     *
     * @return list<string>
     */
    public function stateFormats(): array;

    /** Whether live rooms for this type require the strict collaboration profile. */
    public function requiresStrictProfile(): bool;
}
