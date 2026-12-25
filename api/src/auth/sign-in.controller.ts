import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { AuthUser } from './access-token.js';
import { IdTokenPipe } from './id-token.pipe.js';
import { Public } from './public.decorator.js';
import { GoogleSignInDto, ProfileDto, SignedInDto } from './sign-in.dto.js';
import { SignInService } from './sign-in.service.js';

@Controller('auth')
export class SignInController {
  constructor(private readonly signIn: SignInService) {}

  @Public()
  @Post('google')
  @HttpCode(200)
  @ApiBody({ type: GoogleSignInDto })
  @ApiOkResponse({ type: SignedInDto })
  @ApiBadRequestResponse({ description: 'No idToken in the body' })
  @ApiUnauthorizedResponse({ description: 'The ID token cannot be trusted' })
  @ApiForbiddenResponse({ description: 'Another domain or a disabled user' })
  @ApiServiceUnavailableResponse({
    description: 'Not configured, or Google or the database does not answer',
  })
  google(@Body(IdTokenPipe) idToken: string): Promise<SignedInDto> {
    return this.signIn.signInWithGoogle(idToken);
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
