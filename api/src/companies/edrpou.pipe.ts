import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { isCompanyCode } from '../domain/code.js';

@Injectable()
export class EdrpouPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (!isCompanyCode(value)) {
      throw new BadRequestException(
        `Invalid EDRPOU code "${value}", must be 8 or 10 digits`,
      );
    }
    return value;
  }
}
