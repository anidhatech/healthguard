import { Module } from '@nestjs/common';
import { AbdmExchangeService } from './abdm-exchange.service.js';
import { HipCallbackController, HipCallbackService } from './hip-callback.controller.js';
import { HipLinkTokenService } from './hip-link-token.service.js';

/** Milestone 2: this system as a health information provider. */
@Module({
  controllers: [HipCallbackController],
  providers: [AbdmExchangeService, HipCallbackService, HipLinkTokenService],
  exports: [AbdmExchangeService, HipCallbackService, HipLinkTokenService],
})
export class HipModule {}
