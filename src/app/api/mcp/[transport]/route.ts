import { TRACKER_TIME_ZONE, workoutDateRange, withWorkoutDate } from '@/lib/calendar'
import { createMcpHandler, withMcpAuth } from 'mcp-handler'
import { z } from 'zod'
import prisma from '@/lib/prisma'
import { isValidApiToken } from '@/lib/api-auth'
import { runPelotonSync } from '@/lib/peloton-sync'
import { runTonalSync } from '@/lib/tonal-sync'
import { limitMcp, limitSync, limitMutation } from '@/lib/rate-limit'
import { parseWorkoutDate } from '@/lib/workout-date'
import { logAudit } from '@/lib/audit-log'
import { FREE_WEIGHT_ROUTINES, combinedWeightOptions, isValidCombinedWeight, mergeProgress } from '@/lib/freeWeights'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

/**
 * Allow-list for CORS (F-09). The MCP endpoint is consumed by native
 * clients (Claude Desktop, Codex, Cursor), so a browser will only show
 * up here in development. We allow the production app origin (so the
 * admin UI can call its own /api/mcp without dropping the bearer token
 * to a third-party origin) plus localhost for dev. ANY other origin
 * gets no CORS headers, which the browser will then treat as a denied
 * cross-origin call.
 */
function allowedOrigin(req: Request): string | null {
  const origin = req.headers.get('origin')
  if (!origin) return null
  const allow = new Set<string>()
  if (process.env.APP_BASE_URL) allow.add(process.env.APP_BASE_URL.replace(/\/$/, ''))
  if (process.env.VERCEL_URL) allow.add(`https://${process.env.VERCEL_URL}`)
  if (process.env.NODE_ENV !== 'production') {
    allow.add('http://localhost:3000')
    allow.add('http://127.0.0.1:3000')
  }
  return allow.has(origin) ? origin : null
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = allowedOrigin(req)
  if (!origin) return {}
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name',
    'access-control-max-age': '600',
    vary: 'origin',
  }
}

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      'list_workouts',
      {
        description: 'List workout sessions with recorded values, workoutDate (YYYY-MM-DD), and timeZone. ' +
          'Group by workoutDate, never by the UTC date in date. Year, quarter, startDate, and endDate ' +
          'use America/Los_Angeles calendar days including DST; endDate is inclusive. ' +
          'Quarter requires year. Filters intersect; since remains an exact ISO-8601 timestamp. ' +
          'Most recent first; limited results may be incomplete. Minutes are recorded minutes, without outdoor bonus.',
        inputSchema: z.object({
          year: z.number().int().min(2020).max(2100).optional()
            .describe('Pacific calendar year filter (e.g. 2026). Required with quarter.'),
          quarter: z.number().int().min(1).max(4).optional()
            .describe('Pacific calendar quarter, 1–4. Requires year.'),
          startDate: z.string().optional()
            .describe('Inclusive first Pacific workout day, YYYY-MM-DD.'),
          endDate: z.string().optional()
            .describe('Inclusive last Pacific workout day, YYYY-MM-DD. Use a cutoff date for quarter-to-date.'),
          source: z.string().optional()
            .describe('Workout source, e.g. "Peloton", "Tonal", "Cannondale", "Gym".'),
          activity: z.string().optional()
            .describe('Activity name, e.g. "Cycling", "Weight Lifting", "Running".'),
          since: z.string().datetime({ offset: true }).optional()
            .describe('ISO-8601 timestamp — only return workouts on or after this date.'),
          limit: z.number().int().min(1).max(1000).default(100)
            .describe('Max rows to return (1-1000). Default 100.'),
        }),
      },
      async ({ year, quarter, startDate, endDate, source, activity, since, limit }) => {
        const where: {
          date?: { gte?: Date; lt?: Date }
          source?: string
          activity?: string
          deletedAt: null
        } = { deletedAt: null }

        try {
          where.date = workoutDateRange({ year, quarter, startDate, endDate, since })
        } catch (error) {
          return { content: [{ type: 'text', text: error instanceof Error ? error.message : 'Invalid date filters' }], isError: true }
        }
        if (source) where.source = source
        if (activity) where.activity = activity

        const rows = await prisma.workoutSession.findMany({
          where,
          orderBy: { date: 'desc' },
          take: limit,
        })

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              count: rows.length,
              timeZone: TRACKER_TIME_ZONE,
              filters: { year, quarter, startDate, endDate, source, activity, since, limit },
              workouts: rows.map(withWorkoutDate),
            }, null, 2),
          }],
        }
      },
    )

    server.registerTool(
      'get_workout',
      {
        description: 'Fetch a workout by ID, including its Pacific workoutDate and timeZone. Use workoutDate for calendar grouping.',
        inputSchema: z.object({ id: z.string().min(1).describe('Workout session ID (cuid).') }),
      },
      async ({ id }) => {
        const row = await prisma.workoutSession.findUnique({ where: { id } })
        if (!row || row.deletedAt) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: 'not_found', id }) }],
            isError: true,
          }
        }
        return { content: [{ type: 'text', text: JSON.stringify(withWorkoutDate(row), null, 2) }] }
      },
    )

    server.registerTool(
      'create_workout',
      {
        description: 'Create a new workout session. Use this for manual entries; for Peloton/Tonal use the sync tools.',
        inputSchema: z.object({
          date: z.string().describe('Workout date. ISO-8601 date or full timestamp.'),
          source: z.string().min(1).describe('e.g. "Peloton", "Tonal", "Cannondale", "Gym", "Other".'),
          activity: z.string().min(1).describe('e.g. "Cycling", "Running", "Weight Lifting", "Yoga".'),
          minutes: z.number().int().min(0).max(1440),
          miles: z.number().min(0).max(500).optional(),
          weightLifted: z.number().min(0).max(200000).optional(),
          notes: z.string().max(2000).optional(),
        }),
      },
      async ({ date, source, activity, minutes, miles, weightLifted, notes }, extra) => {
        const req = extra.http?.req
        if (req && limitMutation(req)) return { content: [{ type: 'text', text: 'Too many requests' }], isError: true }

        const workoutDate = parseWorkoutDate(date)
        if (!workoutDate) return { content: [{ type: 'text', text: 'Invalid workout date' }], isError: true }
        const created = await prisma.workoutSession.create({
          data: {
            date: workoutDate,
            source,
            activity,
            minutes,
            miles: miles ?? null,
            weightLifted: weightLifted ?? null,
            notes: notes ?? null,
          },
        })
        if (req) await logAudit(req, null, 'mcp.create_workout', { id: created.id, source, activity })
        return { content: [{ type: 'text', text: JSON.stringify({ workout: withWorkoutDate(created) }, null, 2) }] }
      },
    )

    server.registerTool(
      'update_workout',
      {
        description: 'Update fields on an existing workout. Only provided fields are changed.',
        inputSchema: z.object({
          id: z.string().min(1),
          date: z.string().optional(),
          source: z.string().optional(),
          activity: z.string().optional(),
          minutes: z.number().int().min(0).max(1440).optional(),
          miles: z.number().min(0).max(500).nullable().optional(),
          weightLifted: z.number().min(0).max(200000).nullable().optional(),
          notes: z.string().max(2000).nullable().optional(),
        }),
      },
      async ({ id, date, source, activity, minutes, miles, weightLifted, notes }, extra) => {
        const req = extra.http?.req
        if (req && limitMutation(req)) return { content: [{ type: 'text', text: 'Too many requests' }], isError: true }

        const data: Record<string, unknown> = {}
        if (date !== undefined) {
          const parsed = parseWorkoutDate(date)
          if (!parsed) return { content: [{ type: 'text', text: 'Invalid workout date' }], isError: true }
          data.date = parsed
        }
        if (source !== undefined) data.source = source
        if (activity !== undefined) data.activity = activity
        if (minutes !== undefined) data.minutes = minutes
        if (miles !== undefined) data.miles = miles
        if (weightLifted !== undefined) data.weightLifted = weightLifted
        if (notes !== undefined) data.notes = notes

        const updated = await prisma.workoutSession.update({ where: { id, deletedAt: null }, data })
        if (req) await logAudit(req, null, 'mcp.update_workout', { id, fields: Object.keys(data) })
        return { content: [{ type: 'text', text: JSON.stringify({ workout: withWorkoutDate(updated) }, null, 2) }] }
      },
    )

    server.registerTool(
      'delete_workout',
      {
        description: 'Soft-delete a workout session by ID. Sets deletedAt; row remains for audit.',
        inputSchema: z.object({ id: z.string().min(1) }),
      },
      async ({ id }, extra) => {
        const req = extra.http?.req
        if (req && limitMutation(req)) return { content: [{ type: 'text', text: 'Too many requests' }], isError: true }

        // F-06: soft-delete instead of hard-delete so a runaway agent
        // cannot destroy data irreversibly.
        await prisma.workoutSession.update({
          where: { id },
          data: { deletedAt: new Date() },
        })
        if (req) await logAudit(req, null, 'mcp.delete_workout', { id })
        return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, id, soft: true }) }] }
      },
    )

    server.registerTool(
      'list_freeweight_progress',
      {
        description: 'List the current Free Weights travel-mode programming: every exercise across the ' +
          'Push/Pull/Legs routines with its current dumbbell weight and reps/set, merging any ' +
          'saved progression over the built-in defaults. Read-only; useful for reviewing how ' +
          'programming has progressed over time.',
        inputSchema: z.object({}),
      },
      async () => {
        const rows = await prisma.freeWeightProgress.findMany()
        const merged = mergeProgress(FREE_WEIGHT_ROUTINES, rows)
        const exercises = merged.flatMap(routine =>
          routine.exercises.map(ex => ({
            routineId: routine.id,
            routineName: routine.name,
            exerciseId: ex.id,
            name: ex.name,
            load: ex.load,
            sets: ex.sets,
            reps: ex.reps,
            weightPerDumbbell: ex.weightPerDumbbell,
            isOverridden: rows.some(r => r.exerciseId === ex.id),
          }))
        )
        return { content: [{ type: 'text', text: JSON.stringify({ exercises }, null, 2) }] }
      },
    )

    server.registerTool(
      'set_freeweight_progress',
      {
        description: 'Update the current reps/set (and optionally dumbbell weight) baseline for one Free ' +
          'Weights exercise. Weight must be a single dumbbell pair (5, 10, 15, or 20 lb) or a sum ' +
          'of stacked pairs (e.g. 30 for a 20 + 10 stack). Use list_freeweight_progress first to ' +
          'find the exerciseId slug.',
        inputSchema: z.object({
          exerciseId: z.string().min(1).describe('Exercise slug, e.g. "push-overhead-press".'),
          reps: z.number().int().min(1).max(100),
          weightPerDumbbell: z.number().int().min(5).max(50)
            .describe(`Single tier or stacked-tier sum. Valid values: ${combinedWeightOptions().join(', ')}.`),
        }),
      },
      async ({ exerciseId, reps, weightPerDumbbell }, extra) => {
        const req = extra.http?.req
        if (req && limitMutation(req)) return { content: [{ type: 'text', text: 'Too many requests' }], isError: true }

        const known = FREE_WEIGHT_ROUTINES.some(r => r.exercises.some(ex => ex.id === exerciseId))
        if (!known) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: 'unknown_exercise_id', exerciseId }) }],
            isError: true,
          }
        }
        if (!isValidCombinedWeight(weightPerDumbbell)) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: 'invalid_weight', weightPerDumbbell }) }],
            isError: true,
          }
        }
        const updated = await prisma.freeWeightProgress.upsert({
          where: { exerciseId },
          update: { reps, weightPerDumbbell },
          create: { exerciseId, reps, weightPerDumbbell },
        })
        if (req) await logAudit(req, null, 'mcp.set_freeweight_progress', { exerciseId, reps, weightPerDumbbell })
        return { content: [{ type: 'text', text: JSON.stringify({ progress: updated }, null, 2) }] }
      },
    )

    server.registerTool(
      'list_goals',
      {
        description: 'List all configured goals (annual targets + derived weekly/quarterly values).',
        inputSchema: z.object({}),
      },
      async () => {
        const goals = await prisma.goal.findMany({ orderBy: { year: 'desc' } })
        return {
          content: [{ type: 'text', text: JSON.stringify({ count: goals.length, goals }, null, 2) }],
        }
      },
    )

    server.registerTool(
      'peloton_status',
      {
        description: 'Check whether the app has valid Peloton credentials stored.',
        inputSchema: z.object({}),
      },
      async () => {
        const cred = await prisma.pelotonCredential.findFirst()
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ connected: !!cred, userId: cred?.userId ?? null }),
          }],
        }
      },
    )

    server.registerTool(
      'sync_peloton',
      {
        description: 'Trigger a Peloton sync — pulls new workouts from the Peloton API into the database. ' +
          'Returns counts of synced / updated / skipped / total inspected.',
        inputSchema: z.object({
          limit: z.number().int().min(50).max(2000).default(200)
            .describe('Max workouts to inspect from Peloton (50-2000, default 200).'),
        }),
      },
      async ({ limit }, extra) => {
        const req = extra.http?.req
        if (req && limitSync(req)) return { content: [{ type: 'text', text: 'Too many requests' }], isError: true }
        try {
          // F-04: call the sync lib directly — no self-fetch, no token
          // in an outbound request that could be redirected.
          const result = await runPelotonSync(limit)
          if (req) await logAudit(req, null, 'mcp.sync_peloton', { limit, result })
          return { content: [{ type: 'text', text: JSON.stringify(result) }] }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'sync_failed'
          return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true }
        }
      },
    )

    server.registerTool(
      'tonal_status',
      {
        description: 'Check whether the app has valid Tonal credentials stored.',
        inputSchema: z.object({}),
      },
      async () => {
        const cred = await prisma.tonalCredential.findFirst()
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ connected: !!cred, userId: cred?.userId ?? null }),
          }],
        }
      },
    )

    server.registerTool(
      'sync_tonal',
      {
        description: 'Trigger a Tonal sync — pulls new workouts from the Tonal API into the database. ' +
          'Returns counts of synced / updated / skipped / total inspected.',
        inputSchema: z.object({
          limit: z.number().int().min(50).max(2000).default(200)
            .describe('Max workouts to inspect from Tonal (50-2000, default 200).'),
        }),
      },
      async ({ limit }, extra) => {
        const req = extra.http?.req
        if (req && limitSync(req)) return { content: [{ type: 'text', text: 'Too many requests' }], isError: true }
        try {
          const result = await runTonalSync(limit)
          if (req) await logAudit(req, null, 'mcp.sync_tonal', { limit, result })
          return { content: [{ type: 'text', text: JSON.stringify(result) }] }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'sync_failed'
          return { content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true }
        }
      },
    )
  },
  {
    serverInfo: { name: 'fitness-tracker', version: '0.2.0' },
    verboseLogs: false,
  },
)

const authed = withMcpAuth(
  handler,
  async (_req, bearerToken) => {
    if (!isValidApiToken(bearerToken ?? null)) return undefined
    return {
      token: 'redacted',
      clientId: 'fitness-tracker-pat',
      scopes: ['workouts:read', 'workouts:write', 'sync:run'],
    }
  },
  { required: true },
)

/**
 * Wrap the authed handler with rate limiting (F-06) and CORS headers
 * (F-09). OPTIONS pre-flight is handled explicitly so browser clients
 * from allow-listed origins succeed.
 */
async function withGuards(req: Request): Promise<Response> {
  // Pre-flight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) })
  }

  // Rate-limit MCP requests (separate bucket for sync tools could be added
  // by inspecting the JSON-RPC body, but that requires consuming the
  // stream; the global cap below covers the worst case).
  const limited = limitMcp(req)
  if (limited) {
    const headers = new Headers(limited.headers)
    for (const [k, v] of Object.entries(corsHeaders(req))) headers.set(k, v)
    return new Response(limited.body, { status: 429, headers })
  }

  const res = await authed(req)
  // Merge CORS headers onto the MCP handler's response.
  const headers = new Headers(res.headers)
  for (const [k, v] of Object.entries(corsHeaders(req))) headers.set(k, v)
  return new Response(res.body, { status: res.status, headers })
}

export {
  withGuards as GET,
  withGuards as POST,
  withGuards as DELETE,
  withGuards as OPTIONS,
}
