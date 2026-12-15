import { Injectable } from '@nestjs/common';

/**
 * Source of the current time. Abstract class so Nest can inject it by class
 * token and tests can bind a fixed clock.
 */
export abstract class Clock {
  abstract now(): Date;
}

@Injectable()
export class SystemClock extends Clock {
  now(): Date {
    return new Date();
  }
}
