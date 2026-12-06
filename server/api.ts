import 'reflect-metadata'
import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Module, NotFoundException, Param, Post, Query } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { pool } from './db'

const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0

@Controller()
class EventsController {
  @Post('webhooks')
  @HttpCode(202)
  async ingest(@Body() body: any) {
    if (!nonempty(body?.eventId) || !nonempty(body.type) || !nonempty(body.data?.orderId)) {
      throw new BadRequestException('Expected eventId, type and data.orderId as nonempty strings')
    }
    const mode = body.data.simulate
    if (mode !== undefined && (typeof mode !== 'string' ||
        !/^(ok|always_fail|(?:slow|fail_then_succeed):\d+)$/.test(mode))) {
      throw new BadRequestException('Invalid data.simulate')
    }
    await pool.query('INSERT INTO webhook_events(event_id,payload) VALUES($1,$2) ON CONFLICT(event_id) DO NOTHING', [body.eventId, body])
    return { eventId: body.eventId }
  }

  @Get('events')
  async list(@Query('before') before?: string) {
    if (before && !/^\d{1,18}$/.test(before)) throw new BadRequestException('Invalid cursor')
    return (await pool.query(`SELECT id,event_id,status,attempts,last_error,received_at
      FROM webhook_events WHERE ($1::bigint IS NULL OR id < $1)
      ORDER BY id DESC LIMIT 50`, [before || null])).rows
  }

  @Get('events/:id/attempts')
  async history(@Param('id') id: string) {
    return (await pool.query('SELECT * FROM processing_attempts WHERE event_id=$1 ORDER BY attempt DESC', [id])).rows
  }

  @Post('events/:id/retry')
  @HttpCode(202)
  async retry(@Param('id') id: string) {
    const result = await pool.query(`UPDATE webhook_events SET status='pending',budget_used=0,
      available_at=now(),last_error=NULL WHERE event_id=$1 AND status='failed'`, [id])
    if (result.rowCount) return { eventId: id }
    if (!(await pool.query('SELECT 1 FROM webhook_events WHERE event_id=$1', [id])).rowCount) throw new NotFoundException()
    throw new ConflictException('Only permanently failed events can be retried')
  }
}
@Module({ controllers: [EventsController] })
class ApiModule {}
NestFactory.create(ApiModule).then(app => app.listen(4000, process.env.API_HOST || '0.0.0.0')).catch(error => {
  console.error(error)
  process.exitCode = 1
})
