export type WhatsAppMode = 'off' | 'bridge' | 'cloud';

export interface WhatsAppPublicConfig {
  mode: WhatsAppMode;
  configured: boolean;
  recipientMasked?: string;
  autoAlertPhotos: boolean;
  bridgeUrl?: string;
  bridgeSession?: string;
  phoneNumberId?: string;
  hasSecret: boolean;
}

export interface WhatsAppSendResult {
  ok: true;
  provider: Exclude<WhatsAppMode, 'off'>;
  messageId?: string;
  sentAt: string;
}
