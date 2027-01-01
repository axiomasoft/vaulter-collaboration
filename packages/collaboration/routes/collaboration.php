<?php

declare(strict_types=1);

use Illuminate\Support\Facades\Route;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubAppendController;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubAuthenticateController;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubCheckpointController;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubCommandController;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubCompactionLeaseController;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubCompactionRefusalController;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubLoadController;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubRecheckController;
use Vaulter\Collaboration\Http\Controllers\Collaboration\HubRenewController;
use Vaulter\Collaboration\Http\Middleware\LimitHubAppend;
use Vaulter\Collaboration\Http\Middleware\ResolveCollaborationCall;
use Vaulter\Collaboration\Http\Middleware\TraceCollaborationCall;
use Vaulter\Collaboration\Http\Middleware\VerifyHubSignature;
use Vaulter\Configuration\RoutesOptions;

/*
|--------------------------------------------------------------------------
| Vaulter REST v1 — collaboration module
|--------------------------------------------------------------------------
| Mounted under {routes.prefix}/v1 and named vaulter.v1.*. Loaded only while the collaboration
| module is active; the module middleware answers 404 for a cached route of an inactive module.
|
| The session endpoint is a user-facing route of a document (it lives under documents/{node}, the
| URL the documents package reserves for the content of a document). The Hocuspocus hub's
| server-to-server calls carry a room JWT and a body signature instead of a user session, so they
| live on their own stack — never on the authenticated one. They take no request throttle: one hub is one IP
| that carries every room, so only calls that fail the signature check spend the public rate (RefusedHubCall).
*/

$routes = app(RoutesOptions::class);
Route::prefix($routes->versionedPrefix())
    ->name('vaulter.v1.')
    ->middleware([...$routes->hubMiddleware(), ResolveCollaborationCall::class, TraceCollaborationCall::class])
    ->group(static function (): void {
        Route::post('collaboration/hub/authenticate', HubAuthenticateController::class)->name('collaboration.hub.authenticate');
        Route::post('collaboration/hub/load', HubLoadController::class)->name('collaboration.hub.load');
        // Revocation: a connection's token renewed by the rights now.
        Route::post('collaboration/hub/renew', HubRenewController::class)->name('collaboration.hub.renew');
    });

// Protocol 2 append: the body size is checked by its Content-Length before the signature check reads the body (a seed
// may carry a whole state).
Route::prefix($routes->versionedPrefix())
    ->name('vaulter.v1.')
    ->middleware([...$routes->hubMiddleware(), LimitHubAppend::class.':'.LimitHubAppend::APPEND, ResolveCollaborationCall::class, TraceCollaborationCall::class])
    ->group(static function (): void {
        Route::post('collaboration/hub/append', HubAppendController::class)->name('collaboration.hub.append');
    });

// Protocol 2 compaction and recheck: the hub calls for itself, not for one room connection, so the body signature alone
// authenticates them (no room token); the size gate runs first here too.
Route::prefix($routes->versionedPrefix())
    ->name('vaulter.v1.')
    ->middleware($routes->hubMiddleware())
    ->group(static function (): void {
        Route::post('collaboration/hub/ownership/acquire', HubCommandController::class)
            ->middleware([LimitHubAppend::class, VerifyHubSignature::class])
            ->name('collaboration.hub.ownership.acquire');
        Route::post('collaboration/hub/ownership/renew', HubCommandController::class)
            ->middleware([LimitHubAppend::class, VerifyHubSignature::class])
            ->name('collaboration.hub.ownership.renew');
        Route::post('collaboration/hub/commands/next', HubCommandController::class)
            ->middleware([LimitHubAppend::class, VerifyHubSignature::class])
            ->name('collaboration.hub.commands.next');
        Route::post('collaboration/hub/commands/settle', HubCommandController::class)
            ->middleware([LimitHubAppend::class.':'.LimitHubAppend::APPEND, VerifyHubSignature::class, TraceCollaborationCall::class])
            ->name('collaboration.hub.commands.settle');
        Route::post('collaboration/hub/branches/recover', HubCommandController::class)
            ->middleware([LimitHubAppend::class.':'.LimitHubAppend::APPEND, VerifyHubSignature::class, TraceCollaborationCall::class])
            ->name('collaboration.hub.branches.recover');
        Route::post('collaboration/hub/compaction/lease', HubCompactionLeaseController::class)
            ->middleware([LimitHubAppend::class, VerifyHubSignature::class])
            ->name('collaboration.hub.compaction.lease');
        Route::post('collaboration/hub/compaction/refuse', HubCompactionRefusalController::class)
            ->middleware([LimitHubAppend::class, VerifyHubSignature::class])
            ->name('collaboration.hub.compaction.refuse');
        Route::post('collaboration/hub/checkpoint', HubCheckpointController::class)
            ->middleware([LimitHubAppend::class.':'.LimitHubAppend::CHECKPOINT, VerifyHubSignature::class])
            ->name('collaboration.hub.checkpoint');
        // Revocation: after a control message, what each named connection may do now; every token is verified.
        Route::post('collaboration/hub/recheck', HubRecheckController::class)
            ->middleware([LimitHubAppend::class, VerifyHubSignature::class])
            ->name('collaboration.hub.recheck');
    });
