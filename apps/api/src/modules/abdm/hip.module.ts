import { Module } from '@nestjs/common';
import { AbdmExchangeService } from './abdm-exchange.service.js';
import { HipCareContextService } from './hip-care-context.service.js';
import { HipCallbackController, HipCallbackService } from './hip-callback.controller.js';
import { HipConsentService } from './hip-consent.service.js';
import { HipDeskController } from './hip-desk.controller.js';
import { HipDataTransferService } from './hip-data-transfer.service.js';
import { HipLinkTokenService } from './hip-link-token.service.js';
import { HipUserLinkingService } from './hip-user-linking.service.js';

/** Milestone 2: this system as a health information provider. */
@Module({
  controllers: [HipCallbackController, HipDeskController],
  providers: [
    AbdmExchangeService,
    HipCallbackService,
    HipLinkTokenService,
    HipCareContextService,
    HipUserLinkingService,
    HipConsentService,
    HipDataTransferService,
  ],
  exports: [AbdmExchangeService, HipCallbackService, HipLinkTokenService, HipCareContextService],
})
export class HipModule {}
