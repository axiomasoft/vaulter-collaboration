# Private add-on reference

#### `Vaulter\Collaboration\Contracts\HostUserResolver`

Materialises a host user (`Authorizable`) by id, so the server-to-server
collaboration webhook — which carries only a user id, no session — can run the
`AccessResolver` against a real actor. Returns `null` when the id resolves to nothing
(the webhook then answers `allowed=false` rather than failing open). The default
`Vaulter\Collaboration\HostUserResolver` defers to the configured auth user-provider; bind
your own to override.

```php
interface HostUserResolver
{
    public function find(int|string $id): ?Authorizable;
}
```



## Office command lookup

`CommandJournal::officeCommand()` accepts a previously bound Office route with its exact
tenant key, project, effective subject, resource, document, generation, command, proposal
and plan digest. A running command returns only its state. Terminal commands return receipt
metadata. An unknown or incompatible route returns `null`. Call `officeSettlement()` when
only terminal outcomes are relevant.

The query reads no command content and does not restore a user. Only trusted reconciliation
code with a persisted route should use it. User-facing reads still go through `status()`.

## Additional reference rows

| Collaboration | `CollaborationDriver` (documents) | container binding, `config('vaulter-collaboration.driver')` |

## Host Yjs documents

`CollaborationOptions::supportsHostYjsDocument(string $documentType, string $stateFormat, int $schemaVersion): bool`
checks a strict room against `vaulter-collaboration.host_yjs_documents`. The default is empty.

```php
'strict_profile' => true,
'host_yjs_documents' => [
    'example/items' => ['schema_versions' => [1], 'state_formats' => ['yjs-update-v2']],
],
```

Register the same type with Documents and deploy its matching Hub projection before enabling grants.
Each key uses the Documents vendor/name syntax outside the reserved `vaulter/` namespace.
Versions must be distinct positive JavaScript-safe integers. Host checkpoints use V2.
The driver's usual permission, generation and lease checks still apply.
