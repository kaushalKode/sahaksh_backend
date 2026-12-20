import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { prisma } from '../models/index.js';

const configured = (value) => Boolean(value && String(value).trim());

function buildTransport() {
  if (!env.smtp.enabled) return null;
  return nodemailer.createTransport({
    host: env.smtp.host,
    port: env.smtp.port,
    secure: env.smtp.secure,
    auth: { user: env.smtp.username, pass: env.smtp.password },
  });
}

const transporter = buildTransport();

function money(amount, currency = 'INR') {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format(Number(amount ?? 0));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

async function brandingFooter() {
  const settings = await prisma.siteSettings.findUnique({ where: { id: 'global' } });
  const links = [
    settings?.facebookUrl && `Facebook: ${settings.facebookUrl}`,
    settings?.instagramUrl && `Instagram: ${settings.instagramUrl}`,
    settings?.youtubeUrl && `YouTube: ${settings.youtubeUrl}`,
  ].filter(Boolean);
  const text = `\n\n— Sahaksh League\nPresented by LAKHAN MACHINE TOOLS\n${links.join('\n')}`;
  const html = `<hr><p><strong>Sahaksh League</strong><br>Presented by LAKHAN MACHINE TOOLS</p>${links.length ? `<p>${links.map((link) => `<a href="${escapeHtml(String(link).split(': ').slice(1).join(': '))}">${escapeHtml(String(link).split(': ')[0])}</a>`).join(' · ')}</p>` : ''}`;
  return { text, html };
}

async function sendEmail({ to, subject, text, html }) {
  if (!transporter || !configured(to)) return false;
  await transporter.sendMail({ from: env.smtp.from, to, subject, text, html });
  return true;
}

export async function sendEmailVerificationCode({ to, code }) {
  const footer = await brandingFooter();
  return sendEmail({
    to,
    subject: 'Your Sahaksh email verification code',
    text: `Your Sahaksh email verification code is ${code}. It expires in 5 minutes.${footer.text}`,
    html: `<p>Your Sahaksh email verification code is <strong>${escapeHtml(code)}</strong>.</p><p>It expires in 5 minutes.</p>${footer.html}`,
  });
}

export async function sendWhatsApp({ to, text, branded = true }) {
  if (!env.whatsapp.enabled || !configured(to)) return false;
  if (branded) text += (await brandingFooter()).text;
  const phone = String(to).replace(/[^\d+]/g, '');
  if (env.whatsapp.provider === 'META_CLOUD') {
    const response = await fetch(`https://graph.facebook.com/${env.whatsapp.apiVersion}/${env.whatsapp.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.whatsapp.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, type: 'text', text: { body: text } }),
    });
    if (!response.ok) throw new Error(`Meta WhatsApp API returned ${response.status}`);
    return true;
  }
  if (env.whatsapp.provider === 'TWILIO') {
    const auth = Buffer.from(`${env.whatsapp.accountSid}:${env.whatsapp.authToken}`).toString('base64');
    const body = new URLSearchParams({ From: `whatsapp:${env.whatsapp.senderNumber}`, To: `whatsapp:${phone}`, Body: text });
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.whatsapp.accountSid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!response.ok) throw new Error(`Twilio WhatsApp API returned ${response.status}`);
    return true;
  }
  return false;
}

async function deliver({ user, subject, text, html }) {
  const footer = await brandingFooter();
  text += footer.text;
  html += footer.html;
  const results = await Promise.allSettled([
    sendEmail({ to: user?.email, subject, text, html }),
    sendWhatsApp({ to: user?.phone, text, branded: false }),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') console.error('[notifications] delivery failed:', result.reason?.message ?? result.reason);
  }
}

export function notifyOnboarding(user, role) {
  const roleName = String(role ?? 'VISITOR').replaceAll('_', ' ').toLowerCase();
  const text = `Welcome to Sahaksh, ${user.name}. Your ${roleName} account has been created successfully.`;
  return deliver({
    user,
    subject: 'Welcome to Sahaksh',
    text,
    html: `<p>Welcome to Sahaksh, ${escapeHtml(user.name)}.</p><p>Your ${escapeHtml(roleName)} account has been created successfully.</p>`,
  });
}

export async function notifyPaymentCaptured(orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { user: true, event: true, items: { include: { ticket: true } } } });
  if (!order) return;
  const tickets = (order.items ?? []).flatMap((item) => item.ticket ? [item.ticket.ticketNo] : []);
  const eventName = order.event?.name ?? 'your Sahaksh event';
  const ticketLine = tickets.length ? ` Ticket number${tickets.length > 1 ? 's' : ''}: ${tickets.join(', ')}.` : '';
  const text = `Sahaksh payment successful. Order ${order.orderNo} for ${eventName} was paid: ${money(order.total, order.currency)}.${ticketLine}`;
  await deliver({
    user: order.user,
    subject: `Payment successful — ${eventName}`,
    text,
    html: `<p>Your payment for <strong>${escapeHtml(eventName)}</strong> was successful.</p><p>Order: ${escapeHtml(order.orderNo)}<br>Total: ${escapeHtml(money(order.total, order.currency))}</p>${tickets.length ? `<p>Ticket${tickets.length > 1 ? 's' : ''}: ${escapeHtml(tickets.join(', '))}</p>` : ''}<p>Your receipt is available in your Sahaksh account.</p>`,
  });
}

export async function notifyRefundProcessed(refundId) {
  const refund = await prisma.refund.findUnique({ where: { id: refundId }, include: { user: true, event: true } });
  if (!refund) return;
  const eventName = refund.event?.name ?? 'your Sahaksh event';
  const text = `Sahaksh refund processed. Refund ${refund.refundNo} for ${eventName}: ${money(refund.amount, refund.currency)}.`;
  await deliver({
    user: refund.user,
    subject: `Refund processed — ${eventName}`,
    text,
    html: `<p>Your Sahaksh refund has been processed.</p><p>Refund: ${escapeHtml(refund.refundNo)}<br>Event: ${escapeHtml(eventName)}<br>Amount: ${escapeHtml(money(refund.amount, refund.currency))}</p>`,
  });
}
