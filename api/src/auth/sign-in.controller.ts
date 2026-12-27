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
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { AuthUser } from './access-token.js';
import { CSRF_HEADER, CsrfHeaderGuard } from './csrf-header.guard.js';
import { IdTokenPipe } from './id-token.pipe.js';
import { Public } from './public.decorator.js';
import {
  REFRESH_COOKIE,
  REFRESH_COOKIE_OPTIONS,
  refreshTokenOf,
} from './refresh-cookie.js';
import { GoogleSignInDto, ProfileDto, SignedInDto } from './sign-in.dto.js';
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

@Controller('auth')
export class SignInController {
  constructor(private readonly signIn: SignInService) {}

  @Public()
  @Post('google')
  @HttpCode(200)
  @CookieRoute()
  @ApiBody({ type: GoogleSignInDto })
  @ApiOkResponse({ type: SignedInDto, description: 'Also sets the cookie' })
  @ApiBadRequestResponse({ description: 'No idToken in the body' })
  @ApiUnauthorizedResponse({ description: 'The ID token cannot be trusted' })
  @ApiForbiddenResponse({ description: 'Another domain or a disabled user' })
  @ApiServiceUnavailableResponse({
    description: 'Not configured, or Google or the database does not answer',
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
  @ApiUnauthorizedResponse({ description: 'No valid refresh token' })
  @ApiForbiddenResponse({ description: 'A disabled user' })
  @ApiServiceUnavailableResponse({
    description: 'Not configured, or the database does not answer',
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
  @ApiServiceUnavailableResponse({
    description: 'The database does not answer: the session is still open',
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
  @ApiUnauthorizedResponse({ description: 'No valid access token' })
  @ApiForbiddenResponse({ description: 'The user is disabled or gone' })
  me(@Req() request: { user?: AuthUser }): Promise<ProfileDto> {
    // Without a user only when `AUTH_DISABLED` lets everybody through.
    if (!request.user) throw new UnauthorizedException();
    return this.signIn.currentUser(request.user.id);
  }
}
