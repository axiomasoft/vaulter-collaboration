<?php

declare(strict_types=1);

use Illuminate\Support\Carbon;
use Packman\Config\Exceptions\InvalidConfiguration;
use Vaulter\Collaboration\CollaborationCallResolver;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Collaboration\Contracts\YjsDocumentTypeExtension;
use Vaulter\Collaboration\FirstPartyYjsTypeRegistry;
use Vaulter\Collaboration\HocuspocusCollaborationDriver;
use Vaulter\Collaboration\Tests\Collaboration\HubTestHelpers as Hub;
use Vaulter\Collaboration\Tests\Support\DocumentTestHelpers;
use Vaulter\Documents\Content\OpaqueContent;
use Vaulter\Documents\Data\Collaboration\CollaborationGrant;
use Vaulter\Documents\Data\Collaboration\CollaborationMode;
use Vaulter\Documents\Fixtures\OfficeYjsExtensionFixture;
use Vaulter\Documents\Fixtures\SlidesDocumentTypeFixture;
use Vaulter\Documents\Fixtures\SlidesYjsExtensionFixture;
use Vaulter\Documents\Types\MarkdownDocumentType;
use Vaulter\Documents\Types\RichTextDocumentType;
use Vaulter\Kernel;
use Vaulter\Modules\CompiledModules;
use Vaulter\Modules\SlotContribution;
use Vaulter\ValueObjects\Access\ActorRef;

require_once __DIR__.'/../Support/FirstPartyOfficeFixtures.php';

beforeEach(function (): void {
    Hub::configure();
    Carbon::setTestNow(Carbon::createFromTimestamp(1_700_000_000));
});

afterEach(function (): void {
    Carbon::setTestNow();
});

it('rejects unregistered vaulter/* types by default and keeps host_yjs_documents closed to vaulter/*', function (): void {
    config()->set('vaulter-collaboration.strict_profile', true);
    $driver = app(HocuspocusCollaborationDriver::class);

    foreach (['vaulter/slides', 'vaulter/board', 'vaulter/html', 'vaulter/unknown', 'vaulter/spreadsheet'] as $type) {
        expect($driver->supportsState($type, 'yjs-update-v2', 1, false, CollaborationMode::Write))->toBeFalse();
    }

    expect(static fn (): CollaborationOptions => CollaborationOptions::fromArray([
        'strict_profile' => true,
        'host_yjs_documents' => [
            'vaulter/slides' => ['schema_versions' => [1], 'state_formats' => ['yjs-update-v2']],
        ],
    ]))->toThrow(InvalidConfiguration::class, 'non-reserved vendor/name key');
});

it('supports registered first-party Office types (slides, board, html) via registry and container tag while rejecting unregistered vaulter/unknown', function (): void {
    $registry = app(FirstPartyYjsTypeRegistry::class);
    $registry->register(new OfficeYjsExtensionFixture('vaulter/slides', [1, 2]));
    $registry->register(new OfficeYjsExtensionFixture('vaulter/board', [1]));

    app()->bind('test.yjs.html', static fn (): YjsDocumentTypeExtension => new OfficeYjsExtensionFixture('vaulter/html', [1]));
    app()->tag(['test.yjs.html'], FirstPartyYjsTypeRegistry::TAG);

    // Strict profile off: strict first-party extensions stay closed.
    config()->set('vaulter-collaboration.strict_profile', false);
    $nonStrictDriver = app(HocuspocusCollaborationDriver::class);
    expect($nonStrictDriver->supportsState('vaulter/slides', 'yjs-update-v2', 1, false, CollaborationMode::Write))->toBeFalse()
        ->and($nonStrictDriver->supportsState('vaulter/html', 'yjs-update-v2', 1, false, CollaborationMode::Write))->toBeFalse();

    // Strict profile on: registered types work with exact schema/format matching; unregistered vaulter/unknown fails.
    config()->set('vaulter-collaboration.strict_profile', true);
    $driver = app(HocuspocusCollaborationDriver::class);

    expect($driver->supportsState('vaulter/slides', 'yjs-update-v2', 1, false, CollaborationMode::Write))->toBeTrue()
        ->and($driver->supportsState('vaulter/slides', 'yjs-update-v2', 2, true, CollaborationMode::Read))->toBeTrue()
        ->and($driver->supportsState('vaulter/slides', 'yjs-update-v2', 3, false, CollaborationMode::Write))->toBeFalse()
        ->and($driver->supportsState('vaulter/slides', 'yjs-update-v1', 1, false, CollaborationMode::Write))->toBeFalse()
        ->and($driver->supportsState('vaulter/board', 'yjs-update-v2', 1, false, CollaborationMode::Write))->toBeTrue()
        ->and($driver->supportsState('vaulter/html', 'yjs-update-v2', 1, false, CollaborationMode::Write))->toBeTrue()
        ->and($driver->supportsState('vaulter/unknown', 'yjs-update-v2', 1, false, CollaborationMode::Write))->toBeFalse();

    $grant = new CollaborationGrant(
        nodeId: '42',
        driveId: '7',
        tenant: null,
        principal: new ActorRef('staff', '1'),
        mode: CollaborationMode::Write,
        generation: 0,
        schemaVersion: 1,
        documentType: 'vaulter/html',
        protocol: 'yjs',
        stateFormat: 'yjs-update-v2',
        notAfter: Carbon::now()->getTimestamp() + 300,
    );
    $session = $driver->issueSession($grant);
    $verified = app(CollaborationCallResolver::class)->verifyToken($session->token);
    expect($verified)->not->toBeNull()
        ->and($verified?->stateFormat)->toBe('yjs-update-v2')
        ->and($session->options['writer_binding'] ?? false)->toBeTrue();

    $unknownGrant = new CollaborationGrant(...array_replace(get_object_vars($grant), ['documentType' => 'vaulter/unknown']));
    expect(static fn () => $driver->issueSession($unknownGrant))->toThrow(InvalidArgumentException::class);
});

it('discovers first-party Yjs extensions through the CollaborationModule Packman slot end-to-end', function (): void {
    config()->set('vaulter-collaboration.strict_profile', true);

    $compiled = app(Kernel::class)->compiled();
    $contributions = $compiled->contributions;
    $contributions[YjsDocumentTypeExtension::class][] = new SlotContribution(
        YjsDocumentTypeExtension::class,
        'slides.yjs',
        'collaboration',
        SlidesYjsExtensionFixture::class,
        key: 'vaulter/slides',
    );
    $kernel = new Kernel(app());
    $kernel->seal(new CompiledModules(...array_replace(get_object_vars($compiled), ['contributions' => $contributions])));
    app()->instance(Kernel::class, $kernel);

    DocumentTestHelpers::installTypes([RichTextDocumentType::class, MarkdownDocumentType::class, SlidesDocumentTypeFixture::class]);

    $node = Hub::document(
        content: OpaqueContent::fromArray(['slides' => [['id' => 's1']]]),
        type: 'vaulter/slides',
        schemaVersion: 1,
    );

    $token = Hub::token($node, claims: ['state_format' => 'yjs-update-v2']);
    Hub::call('authenticate', ['room' => Hub::room($node), 'strict_capable' => true], $token)
        ->assertOk()
        ->assertJsonPath('allowed', true)
        ->assertJsonPath('mode', 'rw');
    Hub::call('load', ['room' => Hub::room($node)], $token)
        ->assertOk()
        ->assertJsonPath('type', 'vaulter/slides')
        ->assertJsonPath('state_format', 'yjs-update-v2');
});

it('rejects non-Vaulter namespace and anonymous Yjs extensions from claiming vaulter/* keys', function (): void {
    $registry = new FirstPartyYjsTypeRegistry;
    $anonymous = new class implements YjsDocumentTypeExtension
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
    };

    expect(static fn () => $registry->register($anonymous))->toThrow(InvalidArgumentException::class, 'Vaulter\\*');
});

it('rejects invalid or duplicate first-party Yjs extension registrations', function (YjsDocumentTypeExtension $bad): void {
    $registry = new FirstPartyYjsTypeRegistry;

    expect(static fn () => $registry->register($bad))->toThrow(InvalidArgumentException::class);
})->with([
    'non-vaulter namespace' => [new OfficeYjsExtensionFixture('acme/slides')],
    'builtin rich-text' => [new OfficeYjsExtensionFixture('vaulter/rich-text')],
    'builtin markdown' => [new OfficeYjsExtensionFixture('vaulter/markdown')],
    'uppercase key' => [new OfficeYjsExtensionFixture('vaulter/Slides')],
    'empty schema versions' => [new OfficeYjsExtensionFixture('vaulter/slides', [])],
    'zero schema version' => [new OfficeYjsExtensionFixture('vaulter/slides', [0])],
    'duplicate schema version' => [new OfficeYjsExtensionFixture('vaulter/slides', [1, 1])],
    'empty state formats' => [new OfficeYjsExtensionFixture('vaulter/slides', [1], [])],
    'v1 format on strict extension' => [new OfficeYjsExtensionFixture('vaulter/slides', [1], ['yjs-update-v1'], strict: true)],
    'unknown state format' => [new OfficeYjsExtensionFixture('vaulter/slides', [1], ['foreign'], strict: false)],
]);

it('rejects duplicate first-party documentType registrations', function (): void {
    $registry = new FirstPartyYjsTypeRegistry;
    $registry->register(new OfficeYjsExtensionFixture('vaulter/board'));

    expect(static fn () => $registry->register(new OfficeYjsExtensionFixture('vaulter/board', [2])))
        ->toThrow(InvalidArgumentException::class, 'Duplicate');
});
