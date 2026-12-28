import {
  Body,
  applyDecorators,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { Env } from '../config/env.js';
import { ApiCommonErrors, ApiErrors } from '../http/error.dto.js';
import type { AuthUser } from './access-token.js';
import { CSRF_HEADER, CsrfHeaderGuard } from './csrf-header.guard.js';
import { maxBulkCodes } from '../bulk/bulk-codes.pipe.js';
import { DEMO_RATE_LIMIT, DemoCapGuard, DemoGuard } from './demo.js';
import { IdTokenPipe } from './id-token.pipe.js';
import { Public } from './public.decorator.js';
import { RateLimitBucket } from './rate-limit-bucket.decorator.js';
import {
  REFRESH_COOKIE,
  REFRESH_COOKIE_OPTIONS,
  refreshTokenOf,
} from './refresh-cookie.js';
import {
  AuthMethodsDto,
  GoogleSignInDto,
  ProfileDto,
  SignedInDto,
} from './sign-in.dto.js';
import { type SignedIn, SignInService } from './sign-in.service.js';

/** What a route which sets or reads the cookie asks of a request. */
const CookieRoute = () =>
  applyDecorators(
    UseGuards(CsrfHeaderGuard),
    ApiHeader({
      name: CSRF_HEADER,
      required: true,
      description: 'Any value; its absence gets 403',
    }),
  );

/** The parser reads a body on every route, also where none is expected. */
const PARSER_ERRORS = {
  413: 'The body is too large',
  415: 'The charset or encoding of the body is not supported',
};

/** The refresh token goes into the cookie, where no script can read it. */
function answer(response: Response, { refresh, ...body }: SignedIn) {
  response.cookie(REFRESH_COOKIE, refresh.token, {
    ...REFRESH_COOKIE_OPTIONS,
    // Whole seconds, rounded: the cookie lasts as long as the stored token.
    maxAge:
      Math.round((refresh.expiresAt.getTime() - Date.now()) / 1000) * 1000,
  });
  return body;
}

@ApiCommonErrors()
@Controller('auth')
export class SignInController {
  constructor(
    private readonly signIn: SignInService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** For the sign-in page, which has nobody signed in yet. */
  @Public()
  @Get('methods')
  @ApiOkResponse({ type: AuthMethodsDto })
  methods(): AuthMethodsDto {
    const demo = this.config.get('AUTH_DEMO_LOGIN', { infer: true });
    return { demo, maxBulkCodes: maxBulkCodes(demo) };
  }

  @Public()
  @Post('demo')
  @HttpCode(200)
  @RateLimitBucket('demo', DEMO_RATE_LIMIT)
  // Above, so that it runs last: a refused request uses up none of the cap.
  @UseGuards(DemoCapGuard)
  @CookieRoute()
  // Below, so that it runs first: without the demo nothing is asked for.
  @UseGuards(DemoGuard)
  @ApiOkResponse({ type: SignedInDto, description: 'Also sets the cookie' })
  @ApiErrors({
    400: 'The body is not JSON',
    403: `No ${CSRF_HEADER} header`,
    404: 'There is no demo here',
    ...PARSER_ERRORS,
    503: 'Not configured, or the database does not answer',
  })
  async demo(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SignedInDto> {
    const previous = refreshTokenOf(request.headers.cookie);
    return answer(response, await this.signIn.signInToDemo(previous));
  }

  @Public()
  @Post('google')
  @HttpCode(200)
  @CookieRoute()
  @ApiBody({ type: GoogleSignInDto })
  @ApiOkResponse({ type: SignedInDto, description: 'Also sets the cookie' })
  @ApiErrors({
    400: 'The body is not JSON or has no idToken',
    401: 'The ID token cannot be trusted',
    403: `No ${CSRF_HEADER} header, another domain or account, or a disabled user`,
    ...PARSER_ERRORS,
    503: 'Not configured, or Google or the database does not answer',
  })
  async google(
    @Body(IdTokenPipe) idToken: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SignedInDto> {
    const previous = refreshTokenOf(request.headers.cookie);
    return answer(
      response,
      await this.signIn.signInWithGoogle(idToken, previous),
    );
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  @CookieRoute()
  @ApiOkResponse({ type: SignedInDto, description: 'Also renews the cookie' })
  @ApiErrors({
    400: 'The body is not JSON',
    ...PARSER_ERRORS,
    401: 'No valid refresh token',
    403: `No ${CSRF_HEADER} header, or a disabled user`,
    503: 'Not configured, or the database does not answer',
  })
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SignedInDto> {
    const token = refreshTokenOf(request.headers.cookie);
    try {
      return answer(response, await this.signIn.refresh(token));
    } catch (error) {
      // The token is of no more use; after any other failure it may still be.
      if (
        error instanceof UnauthorizedException ||
        error instanceof ForbiddenException
      ) {
        response.clearCookie(REFRESH_COOKIE, REFRESH_COOKIE_OPTIONS);
      }
      throw error;
    }
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  @CookieRoute()
  @ApiNoContentResponse({
    description: 'The session is ended, or there is none',
  })
  @ApiErrors({
    400: 'The body is not JSON',
    ...PARSER_ERRORS,
    403: `No ${CSRF_HEADER} header`,
    503: 'The database does not answer: the session is still open',
  })
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.signIn.signOut(refreshTokenOf(request.headers.cookie));
    response.clearCookie(REFRESH_COOKIE, REFRESH_COOKIE_OPTIONS);
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOkResponse({ type: ProfileDto })
  @ApiErrors({
    401: 'No valid access token',
    403: 'The user is disabled or gone',
    503: 'The database does not answer',
  })
  me(@Req() request: { user?: AuthUser }): Promise<ProfileDto> {
    // Without a user only when `AUTH_DISABLED` lets everybody through.
    if (!request.user) throw new UnauthorizedException();
    return this.signIn.currentUser(request.user.id);
  }
}
