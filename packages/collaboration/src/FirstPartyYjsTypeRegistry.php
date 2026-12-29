<?php

declare(strict_types=1);

namespace Vaulter\Collaboration;

use Illuminate\Container\Container as LaravelContainer;
use Illuminate\Contracts\Container\Container;
use InvalidArgumentException;
use Packman\Attributes\Api;
use Packman\Attributes\Internal;
use Vaulter\Collaboration\Contracts\YjsDocumentTypeExtension;
use Vaulter\Kernel;

/**
 * Registry of opt-in first-party `vaulter/*` Yjs document types (`vaulter/slides`, `vaulter/board`,
 * `vaulter/html`, etc.). Combines direct registrations, container-tagged extensions
 * ({@see self::TAG}), and active Packman slot contributions ({@see YjsDocumentTypeExtension}) while
 * keeping unregistered `vaulter/*` types rejected by default.
 */
#[Api(since: '1.0')]
final class FirstPartyYjsTypeRegistry
{
    /** Container tag that optional first-party modules may use to register Yjs document extensions. */
    public const string TAG = 'vaulter.collaboration.yjs_document_types';

    private const int MAX_SAFE_INT = 9007199254740991;

    /** Built-in TipTap document types that cannot be shadowed by extensions. */
    private const array BUILTIN_TYPES = ['vaulter/rich-text', 'vaulter/markdown'];

    /** @var array<string, YjsDocumentTypeExtension> */
    private array $registered = [];

    #[Internal]
    public function __construct(
        private readonly ?Container $container = null,
        private readonly ?Kernel $kernel = null,
    ) {}

    /** Register a first-party `vaulter/*` Yjs document extension. */
    public function register(YjsDocumentTypeExtension $extension): void
    {
        $type = self::validate($extension);
        if (isset($this->registered[$type])) {
            throw new InvalidArgumentException(sprintf('Duplicate first-party Yjs document type registration: %s.', $type));
        }

        $this->registered[$type] = $extension;
    }

    /** Whether a registered first-party `vaulter/*` extension accepts the given binding and profile. */
    public function supports(string $documentType, string $stateFormat, int $schemaVersion, bool $strictProfile): bool
    {
        $extension = $this->find($documentType);
        if ($extension === null) {
            return false;
        }
        if ($extension->requiresStrictProfile() && !$strictProfile) {
            return false;
        }

        return in_array($schemaVersion, $extension->schemaVersions(), true)
            && in_array($stateFormat, $extension->stateFormats(), true);
    }

    /** Find the registered extension for a document type, or null if none is registered. */
    public function find(string $documentType): ?YjsDocumentTypeExtension
    {
        return $this->all()[$documentType] ?? null;
    }

    /**
     * All registered first-party extensions indexed by document type key.
     *
     * @return array<string, YjsDocumentTypeExtension>
     */
    public function all(): array
    {
        $extensions = $this->registered;

        $kernel = $this->kernel;
        if (!$kernel instanceof Kernel && $this->container instanceof Container && $this->container->bound(Kernel::class)) {
            $kernel = $this->container->make(Kernel::class);
        }

        if ($kernel instanceof Kernel && $kernel->isValid()) {
            foreach ($kernel->extensions()->resolve(YjsDocumentTypeExtension::class) as $extension) {
                $this->merge($extensions, $extension);
            }
        }

        if ($this->container instanceof LaravelContainer) {
            foreach ($this->container->tagged(self::TAG) as $tagged) {
                if (!$tagged instanceof YjsDocumentTypeExtension) {
                    throw new InvalidArgumentException(sprintf(
                        'Container tag %s must contain only %s implementations.',
                        self::TAG,
                        YjsDocumentTypeExtension::class,
                    ));
                }
                $this->merge($extensions, $tagged);
            }
        }

        return $extensions;
    }

    /**
     * @param array<string, YjsDocumentTypeExtension> $extensions
     */
    private function merge(array &$extensions, YjsDocumentTypeExtension $extension): void
    {
        $type = self::validate($extension);
        if (isset($extensions[$type]) && $extension::class !== $extensions[$type]::class) {
            throw new InvalidArgumentException(sprintf('Duplicate first-party Yjs document type registration: %s.', $type));
        }

        $extensions[$type] ??= $extension;
    }

    /** A class shipped by a Vaulter package (not a test double, not an anonymous class). */
    private static function isFirstParty(string $class): bool
    {
        return str_starts_with($class, 'Vaulter\\') && !str_contains($class, '\\Tests\\') && !str_contains($class, '@anonymous');
    }

    private static function validate(YjsDocumentTypeExtension $extension): string
    {
        $type = $extension->documentType();
        if (!self::isFirstParty($extension::class)) {
            throw new InvalidArgumentException(sprintf(
                'First-party Yjs document extension %s must belong to a Vaulter\\* package namespace.',
                $extension::class,
            ));
        }
        if (preg_match('/\Avaulter\/[a-z0-9-]+\z/', $type) !== 1 || in_array($type, self::BUILTIN_TYPES, true)) {
            throw new InvalidArgumentException(sprintf(
                'First-party Yjs document type "%s" must use a non-builtin vaulter/<name> key.',
                $type,
            ));
        }

        $versions = $extension->schemaVersions();
        if ($versions === []) {
            throw new InvalidArgumentException(sprintf('First-party Yjs document type "%s" must declare at least one schema version.', $type));
        }
        $seenVersions = [];
        foreach ($versions as $version) {
            if ($version <= 0 || $version > self::MAX_SAFE_INT || isset($seenVersions[$version])) {
                throw new InvalidArgumentException(sprintf('First-party Yjs document type "%s" must declare distinct positive safe integer schema versions.', $type));
            }
            $seenVersions[$version] = true;
        }

        $formats = $extension->stateFormats();
        if ($formats === []) {
            throw new InvalidArgumentException(sprintf('First-party Yjs document type "%s" must declare at least one state format.', $type));
        }
        $allowedFormats = $extension->requiresStrictProfile() ? ['yjs-update-v2'] : ['yjs-update-v1', 'yjs-update-v2'];
        $seenFormats = [];
        foreach ($formats as $format) {
            if (!in_array($format, $allowedFormats, true) || isset($seenFormats[$format])) {
                throw new InvalidArgumentException(sprintf(
                    'First-party Yjs document type "%s" declared unsupported or duplicate state format "%s".',
                    $type,
                    $format,
                ));
            }
            $seenFormats[$format] = true;
        }

        return $type;
    }
}
