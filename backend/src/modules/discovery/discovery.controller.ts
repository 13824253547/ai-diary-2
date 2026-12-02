import { CurrentUserId } from "../auth/auth-request";
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpException, NotFoundException, Param, Post, Put, Query } from '@nestjs/common';
import { DISCOVERY_PAGE_SIZES, DiscoveryService, DiscoveryStoryError } from './discovery.service';

type SetLikeBody = {
  liked?: unknown;
};

function isDecimalIntegerParam(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value);
}

@Controller('discovery')
export class DiscoveryController {
  constructor(private readonly service: DiscoveryService) {}

  @Get('stories')
  async listStories(
    @Query('keyword') keyword: unknown,
    @Query('page') pageParam: unknown,
    @Query('pageSize') pageSizeParam: unknown,
    @Query('category') categoryParam: unknown,
    @Query('city') cityParam: unknown,
    @CurrentUserId() ownerUserId: string,
  ) {

    if (pageParam !== undefined && !isDecimalIntegerParam(pageParam)) {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'page must be a positive decimal integer', retryable: false },
      });
    }
    if (pageSizeParam !== undefined && !isDecimalIntegerParam(pageSizeParam)) {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'pageSize must be a decimal integer', retryable: false },
      });
    }
    if (keyword !== undefined && typeof keyword !== 'string') {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'keyword must be a string', retryable: false },
      });
    }
    const page = Number(pageParam ?? '1');
    const pageSize = Number(pageSizeParam ?? '20');
    if (!Number.isSafeInteger(page) || page < 1) {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'page must be a positive integer', retryable: false },
      });
    }
    if (!DISCOVERY_PAGE_SIZES.includes(pageSize as typeof DISCOVERY_PAGE_SIZES[number])) {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'unsupported discovery page size', retryable: false },
      });
    }
    if (categoryParam !== 'latest' && categoryParam !== 'same-city') {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'discovery category is not available', retryable: false },
      });
    }
    if (categoryParam === 'same-city'
      && (typeof cityParam !== 'string' || !cityParam.trim() || cityParam.length > 191)) {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'a valid city is required for same-city stories', retryable: false },
      });
    }

    try {
      return {
        ok: true,
        data: await this.service.listStories({
          keyword,
          page,
          pageSize,
          category: categoryParam,
          ...(typeof cityParam === 'string' ? { city: cityParam } : {}),
        }, ownerUserId),
      };
    } catch (error) {
      this.handleError(error);
    }
  }

  @Get('stories/:storyId')
  async getStory(
    @Param('storyId') storyId: unknown,
    @CurrentUserId() ownerUserId: string,
  ) {

    if (typeof storyId !== 'string' || !storyId.trim()) {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'story ID is invalid', retryable: false },
      });
    }
    try {
      return {
        ok: true,
        data: await this.service.getStory(storyId, ownerUserId),
      };
    } catch (error) {
      this.handleError(error);
    }
  }

  @Put('stories/:storyId/like')
  async setLike(
    @Param('storyId') storyId: unknown,
    @Body() body: SetLikeBody,
    @CurrentUserId() ownerUserId: string,
  ) {

    if (typeof storyId !== 'string' || !storyId.trim()) {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'story ID is invalid', retryable: false },
      });
    }
    if (typeof body?.liked !== 'boolean') {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: 'liked must be a boolean', retryable: false },
      });
    }
    try {
      return {
        ok: true,
        data: await this.service.setLike(storyId, ownerUserId, body.liked),
      };
    } catch (error) {
      this.handleError(error);
    }
  }

  private handleError(error: unknown): never {
    if (error instanceof DiscoveryStoryError && error.code === 'rate_limit_exceeded') {
      throw new HttpException({ ok: false, error: { code: error.code, message: error.message, retryable: true } }, 429);
    }
    if (error instanceof DiscoveryStoryError && error.code === 'not_found') {
      throw new NotFoundException({
        ok: false,
        error: { code: 'not_found', message: error.message, retryable: false },
      });
    }
    if (error instanceof DiscoveryStoryError && error.code === 'interaction_not_available') {
      throw new ConflictException({
        ok: false,
        error: { code: 'interaction_not_available', message: error.message, retryable: false },
      });
    }
    if (error instanceof DiscoveryStoryError) {
      throw new BadRequestException({
        ok: false,
        error: { code: 'invalid_input', message: error.message, retryable: false },
      });
    }
    throw error;
  }

  @Post('stories/:storyId/report')
  async report(@Param('storyId') id: string, @CurrentUserId() actor: string, @Body() body: { reason?: unknown }) {
    return this.moderate(() => this.service.report(this.validateId(id), actor, body?.reason));
  }

  @Put('stories/:storyId/block-author')
  async blockAuthor(@Param('storyId') id: string, @CurrentUserId() actor: string) {
    return this.moderate(() => this.service.blockAuthor(this.validateId(id), actor));
  }

  @Get('blocks')
  async listBlocks(@CurrentUserId() actor: string, @Query('page') page: unknown) {
    return this.moderate(async () => {
      if (page !== undefined && (!isDecimalIntegerParam(page) || Number(page) < 1 || Number(page) > 1_000_000)) {
        throw new DiscoveryStoryError('invalid_input', '页码无效。');
      }
      return this.service.listBlocks(actor, Number(page ?? 1));
    });
  }

  @Delete('blocks/:blockId')
  async unblock(@Param('blockId') id: string, @CurrentUserId() actor: string) {
    return this.moderate(() => this.service.unblock(this.validateId(id), actor));
  }

  private validateId(id: string) {
    if (!id?.trim() || id.length > 191) throw new DiscoveryStoryError('invalid_input', '标识无效。');
    return id;
  }

  private async moderate<T>(operation: () => Promise<T>) {
    try {
      return { ok: true, data: await operation() };
    } catch (error) {
      this.handleError(error);
    }
  }
}
