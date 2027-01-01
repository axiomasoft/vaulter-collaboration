<?php

declare(strict_types=1);

namespace Vaulter\Collaboration\Revocation\Transports;

use Illuminate\Contracts\Redis\Connection;
use Illuminate\Contracts\Redis\Factory;
use Illuminate\Redis\Connections\Connection as RedisConnection;
use Illuminate\Redis\Connections\PhpRedisClusterConnection;
use Illuminate\Redis\Connections\PhpRedisConnection;
use Illuminate\Redis\Connections\PredisConnection;
use Illuminate\Support\Facades\Log;
use Packman\Attributes\Internal;
use RuntimeException;
use Vaulter\Collaboration\Configuration\CollaborationOptions;
use Vaulter\Collaboration\Revocation\ControlTransport;
use Vaulter\Contracts\Observability\MetricsRecorder;

/**
 * `control.transport = redis`: PUBLISH on the literal `vaulter:collab:control` channel of
 * `control.redis.connection` without applying the connection's key prefix; every hub subscribes.
 */
#[Internal]
final readonly class RedisControlTransport implements ControlTransport
{
    public const string CHANNEL = 'vaulter:collab:control';

    public function __construct(
        private Factory $redis,
        private CollaborationOptions $config,
        private MetricsRecorder $metrics,
    ) {}

    public function name(): string
    {
        return 'redis';
    }

    public function publish(string $message): void
    {
        $connectionName = $this->config->controlRedisConnection();
        $connection = $this->redis->connection($connectionName);
        $receivers = $this->rawCommand($connection, 'PUBLISH', self::CHANNEL, $message);
        $count = $this->normalizeCount($receivers);

        if ($count === 0) {
            Log::warning('[Vaulter] Collaboration Redis control channel has no active subscribers.', [
                'channel' => self::CHANNEL,
                'connection' => $connectionName,
            ]);
            $this->metrics->counter(name: 'vaulter_collab_control_no_subscribers_total', labels: ['transport' => 'redis']);
        }
    }

    /**
     * Number of hubs currently subscribed to the raw control channel (`PUBSUB NUMSUB`).
     */
    public function subscriberCount(): int
    {
        $connection = $this->redis->connection($this->config->controlRedisConnection());
        $result = $this->rawCommand($connection, 'PUBSUB', 'NUMSUB', self::CHANNEL);

        if (!is_array($result)) {
            throw new RuntimeException('Unexpected PUBSUB NUMSUB response from Redis control connection.');
        }

        if (array_key_exists(self::CHANNEL, $result)) {
            $count = $this->normalizeCount($result[self::CHANNEL]);
            if ($count !== null) {
                return $count;
            }
        }

        if (array_is_list($result) && count($result) >= 2 && $result[0] === self::CHANNEL) {
            $count = $this->normalizeCount($result[1]);
            if ($count !== null) {
                return $count;
            }
        }

        throw new RuntimeException('Unexpected PUBSUB NUMSUB response shape from Redis control connection.');
    }

    /**
     * Issue a Redis command without applying the connection's key prefix (`OPT_PREFIX` / `KeyPrefixProcessor`).
     */
    private function rawCommand(Connection|RedisConnection $connection, string $command, string ...$arguments): mixed
    {
        if ($connection instanceof PhpRedisClusterConnection) {
            // Cluster rawCommand expects the routing key (or node) before the command name.
            return $connection->command('rawCommand', [self::CHANNEL, $command, ...$arguments]);
        }

        if ($connection instanceof PhpRedisConnection) {
            return $connection->executeRaw([$command, ...$arguments]);
        }

        if ($connection instanceof PredisConnection) {
            return $connection->command('executeRaw', [[$command, ...$arguments]]);
        }

        return $connection->command('rawCommand', [$command, ...$arguments]);
    }

    private function normalizeCount(mixed $value): ?int
    {
        if (is_int($value)) {
            return max(0, $value);
        }

        if (is_string($value) && ctype_digit($value)) {
            return (int) $value;
        }

        return null;
    }
}
