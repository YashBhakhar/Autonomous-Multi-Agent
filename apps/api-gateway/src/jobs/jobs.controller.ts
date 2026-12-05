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

@Controller("jobs")
@UseInterceptors(JobLogInterceptor)
export class JobsController {
  constructor(
    private readonly jobsService: JobsService,
    private readonly jobStream: JobStreamService,
  ) {}

  // 202 when queued, 200 when answered from the exact cache
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  // guards run before pipes, so throttled requests never get validated or hit the db
  @UseGuards(ThrottlerGuard)
  async create(
    @Body({ schema: JobInputSchema }) input: JobInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CreateJobResponse> {
    const { job, cached } = await this.jobsService.create(input);
    if (cached) res.status(HttpStatus.OK);
    return { jobId: job.id, cached };
  }

  @Get()
  list(@Query({ schema: ListJobsQuerySchema }) query: ListJobsQuery): Promise<JobListPage> {
    return this.jobsService.list(query);
  }

  @Get(":id")
  async findOne(@Param("id", { schema: JobIdParamSchema }) id: string): Promise<Job> {
    const job = await this.jobsService.findById(id);
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    return job;
  }

  @Get(":id/sources")
  async sources(
    @Param("id", { schema: JobIdParamSchema }) id: string,
  ): Promise<JobSourcesResponse> {
    const job = await this.jobsService.findById(id);
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    return { passages: await this.jobsService.findCitedPassages(job) };
  }

  // look the job up before returning the observable so an unknown id is a normal 404
  @Sse(":id/stream")
  async stream(
    @Param("id", { schema: JobIdParamSchema }) id: string,
    @Headers("last-event-id") lastEventIdHeader?: string,
    // EventSource can't set headers, so the client's own reconnects pass the id in the url
    @Query("lastEventId") lastEventIdQuery?: string,
  ): Promise<Observable<MessageEvent>> {
    const job = await this.jobsService.findById(id);
    if (!job) throw new NotFoundException(`Job ${id} not found`);
    // header wins: on a browser auto-reconnect the url still has the old id
    return this.jobStream.stream(
      job,
      LastEventIdSchema.parse(lastEventIdHeader ?? lastEventIdQuery),
    );
  }
}
