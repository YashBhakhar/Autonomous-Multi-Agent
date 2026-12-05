import type { Job } from "@repo/db";
import { JobInputSchema } from "@repo/shared-types";
import type { CreateJobResponse, JobInput, JobSourcesResponse } from "@repo/shared-types";
import type { MessageEvent } from "@nestjs/common";
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  Sse,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";
import type { Response } from "express";
import type { Observable } from "rxjs";
import { JobLogInterceptor } from "../logging/job-log.interceptor.js";
import { JobStreamService } from "./job-stream.service.js";
import { JobIdParamSchema, LastEventIdSchema, ListJobsQuerySchema } from "./jobs.schemas.js";
import type { ListJobsQuery } from "./jobs.schemas.js";
import { JobsService } from "./jobs.service.js";
import type { JobListPage } from "./jobs.service.js";

/**
 * A CONTROLLER maps HTTP routes to methods. It handles only HTTP concerns
 * (status codes, params, 404s) and delegates the work to JobsService.
 * All routes here are under /jobs.
 */
@Controller("jobs")
// 11.3: requests about one job log its jobId and traceId.
@UseInterceptors(JobLogInterceptor)
export class JobsController {
  // Constructor injection: Nest reads the parameter type (JobsService) from
  // the emitted metadata and passes in the singleton instance.
  constructor(
    private readonly jobsService: JobsService,
    private readonly jobStream: JobStreamService,
  ) {}

  /**
   * POST /jobs →
   *  - 202 Accepted { jobId, cached: false }: queued. 202 rather than 201:
   *    the job was ACCEPTED, but the work hasn't happened yet. The client
   *    follows up with GET /jobs/:id and the SSE stream.
   *  - 200 OK { jobId, cached: true }: answered from the exact cache (8.1).
   *    The job is already completed: there is nothing to wait for.
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  // Rate limit per client IP (config in ThrottleModule). Guards run BEFORE
  // pipes, so a throttled request gets 429 without its body being validated
  // or reaching the database. Cache hits count too: a limit that depends on
  // what is in the cache would be hard to explain to a client.
  @UseGuards(ThrottlerGuard)
  async create(
    @Body({ schema: JobInputSchema }) input: JobInput,
    // passthrough: we only set the status code; Nest still sends the returned
    // value as JSON (without it, we would have to call res.json() ourselves).
    @Res({ passthrough: true }) res: Response,
  ): Promise<CreateJobResponse> {
    // `input` has already been parsed by the global pipe: trimmed, and with
    // unknown keys stripped. An invalid body never reaches this line (the pipe returns 400).
    const { job, cached } = await this.jobsService.create(input);
    // Overrides @HttpCode's 202: Nest applies that BEFORE calling the handler.
    if (cached) res.status(HttpStatus.OK);
    return { jobId: job.id, cached };
  }

  /**
   * GET /jobs?limit=20&status=failed&q=pgvector&cursor=… →
   * { jobs: newest first (summary columns), nextCursor } (filters: 9.1).
   * The next page: the same query + `cursor=<nextCursor>`.
   */
  @Get()
  list(@Query({ schema: ListJobsQuerySchema }) query: ListJobsQuery): Promise<JobListPage> {
    return this.jobsService.list(query);
  }

  /** GET /jobs/:id → the full job row, or 404. */
  @Get(":id")
  async findOne(@Param("id", { schema: JobIdParamSchema }) id: string): Promise<Job> {
    const job = await this.jobsService.findById(id);
    // Nest turns HttpExceptions into JSON: { statusCode: 404, message, error }.
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    return job;
  }

  /**
   * GET /jobs/:id/sources → { passages: [{ chunkId, content }] }: the text of
   * each passage the report cites (9.3), for the report view's expandable
   * citations. Empty until the job has a report. 404 for an unknown job.
   */
  @Get(":id/sources")
  async sources(
    @Param("id", { schema: JobIdParamSchema }) id: string,
  ): Promise<JobSourcesResponse> {
    const job = await this.jobsService.findById(id);
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    return { passages: await this.jobsService.findCitedPassages(job) };
  }

  /**
   * GET /jobs/:id/stream → Server-Sent Events (text/event-stream).
   * Each event: `id: <job_events.id>` + `data: <JobEvent JSON>`. The response
   * ends after a `completed` or `failed` event. Resume after event N with the
   * `Last-Event-ID: N` header or `?lastEventId=N`.
   *
   * The job is looked up BEFORE the Observable is returned, so an unknown id
   * is still an ordinary 404 JSON response: no SSE headers have been sent yet.
   */
  @Sse(":id/stream")
  async stream(
    @Param("id", { schema: JobIdParamSchema }) id: string,
    @Headers("last-event-id") lastEventIdHeader?: string,
    // 9.2: the same resume point as a query parameter. The browser sends the
    // header only on its OWN automatic reconnects; JavaScript can't set
    // headers on a `new EventSource(url)`. The web client reconnects itself
    // (after an HTTP error the browser gives up for good), so it passes the
    // last id it received in the URL instead.
    @Query("lastEventId") lastEventIdQuery?: string,
  ): Promise<Observable<MessageEvent>> {
    const job = await this.jobsService.findById(id);
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    // The header wins: it's newer. A stream opened with ?lastEventId=12 that
    // the browser later reconnects by itself still carries "12" in its URL,
    // but its header says how far it really got.
    return this.jobStream.stream(
      job,
      LastEventIdSchema.parse(lastEventIdHeader ?? lastEventIdQuery),
    );
  }
}
