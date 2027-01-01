import nodemailer from 'nodemailer';
import QRCode from 'qrcode';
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
    'Instagram: https://www.instagram.com/sahaksh_league/',
    'LinkedIn: https://www.linkedin.com/company/sahaksh-league',
  ].filter(Boolean);
  const text = `\n\n— Sahaksh League\nPresented by LAKHAN MACHINE TOOLS\n${links.join('\n')}`;
  const html = `<hr><p><strong>Sahaksh League</strong><br>Presented by LAKHAN MACHINE TOOLS</p>${links.length ? `<p>${links.map((link) => `<a href="${escapeHtml(String(link).split(': ').slice(1).join(': '))}">${escapeHtml(String(link).split(': ')[0])}</a>`).join(' · ')}</p>` : ''}`;
  return { text, html };
}

async function sendEmail({ to, subject, text, html, attachments = [] }) {
  if (!transporter || !configured(to)) return false;
  await transporter.sendMail({ from: env.smtp.from, to, subject, text, html, attachments });
  return true;
}

function emailShell(title, subtitle, content) {
  return `<div style="margin:0;background:#f3eee8;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#202027"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden"><tr><td style="background:#211b1b;padding:24px 30px;border-bottom:4px solid #e8793f"><div style="font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#f7b47c">SAHAKSH LEAGUE</div><div style="font-size:13px;color:#e8d9ce;margin-top:5px">Presented by LAKHAN MACHINE TOOLS</div></td></tr><tr><td style="padding:28px 30px 10px"><div style="font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#b65d2e">${escapeHtml(subtitle)}</div><h1 style="font-size:26px;line-height:1.2;margin:8px 0 0;color:#211b1b">${escapeHtml(title)}</h1></td></tr><tr><td style="padding:16px 30px 30px;font-size:15px;line-height:1.6">${content}</td></tr></table></div>`;
}

function eventDetails(event) {
  const venue = [event?.venueName, event?.venueAddress, event?.venueCity].filter(Boolean).join(', ') || 'Venue details to be announced';
  const dates = event?.startAt ? `${new Date(event.startAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}${event?.endAt ? ` – ${new Date(event.endAt).toLocaleString('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' })}` : ''}` : 'Schedule to be announced';
  return { venue, dates };
}

async function ticketQrAttachments(tickets) {
  const attachments = [];
  const images = [];
  for (const ticket of tickets) {
    if (!ticket.qrToken) continue;
    const cid = `ticket-${ticket.id}@sahaksh.com`;
    attachments.push({ filename: `${ticket.ticketNo}-qr.png`, content: await QRCode.toBuffer(ticket.qrToken, { type: 'png', width: 360, margin: 2, errorCorrectionLevel: 'H' }), contentType: 'image/png', cid });
    images.push({ ticket, cid });
  }
  return { attachments, images };
}

export async function sendEmailVerificationCode({ to, code }) {
  const footer = await brandingFooter();
  const content = `<p>Use this one-time code to verify your email address and continue your Sahaksh League registration.</p><div style="margin:22px 0;padding:18px;text-align:center;background:#fff4eb;border:1px solid #f1c7a9;border-radius:10px;font-size:32px;font-weight:800;letter-spacing:8px;color:#a9481e">${escapeHtml(code)}</div><p style="margin-bottom:0"><strong>This code expires in 5 minutes.</strong> If you did not request it, you can ignore this email.</p>`;
  return sendEmail({
    to,
    subject: 'Verify your email | Sahaksh League',
    text: `SAHAKSH LEAGUE — EMAIL VERIFICATION\n\nYour verification code is ${code}.\nThis code expires in 5 minutes. If you did not request it, ignore this email.${footer.text}`,
    html: `${emailShell('Verify your email', 'Registration security', content)}${footer.html}`,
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

async function deliver({ user, subject, text, html, attachments = [] }) {
  const footer = await brandingFooter();
  text += footer.text;
  html += footer.html;
  const results = await Promise.allSettled([
    sendEmail({ to: user?.email, subject, text, html, attachments }),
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
    subject: 'Welcome to Sahaksh League',
    text,
    html: emailShell('Welcome to the league', 'Your Sahaksh account', `<p>Hello ${escapeHtml(user.name)},</p><p>Your ${escapeHtml(roleName)} account has been created successfully. We’re glad you’re part of the Sahaksh League community.</p>`),
  });
}

export async function notifyPaymentCaptured(orderId) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      user: true,
      event: true,
      items: {
        include: {
          ticket: true,
          registrationCompetition: {
            include: {
              eventRegistration: {
                include: {
                  ticket: true,
                  competitions: { include: { competition: true, category: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!order) return;
  const tickets = [...new Map((order.items ?? []).flatMap((item) => {
    const ticket = item.ticket ?? item.registrationCompetition?.eventRegistration?.ticket;
    return ticket ? [[ticket.id, ticket]] : [];
  })).values()];
  const eventName = order.event?.name ?? 'your Sahaksh event';
  const { venue, dates } = eventDetails(order.event);
  const qr = await ticketQrAttachments(tickets);
  const ticketLine = tickets.map((ticket) => `Ticket ${ticket.ticketNo}${ticket.eventRegistration?.registrationNo ? ` — Registration ${ticket.eventRegistration.registrationNo}` : ''}`).join('\n');
  const text = `SAHAKSH LEAGUE — PAYMENT CONFIRMED\n\nHello ${order.user?.name ?? 'Sahaksh League member'},\nYour payment for ${eventName} was successful.\nPayment status: PAID\nOrder: ${order.orderNo}\nAmount paid: ${money(order.total, order.currency)}\nEvent date: ${dates}\nVenue: ${venue}\n${ticketLine}\nYour scannable QR ticket is included in this email.`;
  const ticketHtml = tickets.map((ticket, index) => {
    const qrImage = qr.images.find((image) => image.ticket.id === ticket.id);
    const registration = ticket.eventRegistration;
    const competitions = (registration?.competitions ?? []).map((entry) => `${entry.competition?.name ?? 'Competition'}${entry.category?.name ? ` (${entry.category.name})` : ''}`).join(', ');
    return `<div style="margin:16px 0;padding:18px;border:1px solid #e5d9d0;border-radius:10px;background:#fffaf6"><h2 style="font-size:18px;margin:0 0 8px;color:#211b1b">${escapeHtml(ticket.ticketType ?? 'Entry')} ticket ${index + 1}</h2><p style="margin:4px 0"><strong>Ticket number:</strong> ${escapeHtml(ticket.ticketNo)}</p>${registration?.registrationNo ? `<p style="margin:4px 0"><strong>Registration:</strong> ${escapeHtml(registration.registrationNo)}</p>` : ''}${competitions ? `<p style="margin:4px 0"><strong>Competitions:</strong> ${escapeHtml(competitions)}</p>` : ''}${qrImage ? `<div style="margin:14px 0;text-align:center"><img src="cid:${qrImage.cid}" width="220" height="220" alt="Scannable ticket QR code" style="background:#fff;padding:8px;border:1px solid #eaded5;border-radius:8px"></div>` : ''}<p style="margin:0;color:#62554d">Present this QR code at event check-in.</p></div>`;
  }).join('');
  const content = `<p>Hello ${escapeHtml(order.user?.name ?? 'Sahaksh League member')},</p><p>Your payment is <strong style="color:#18734b">PAID</strong>. Your event registration is confirmed and your ticket is ready.</p><div style="padding:16px;background:#f6f1ec;border-radius:10px"><strong>Event:</strong> ${escapeHtml(eventName)}<br><strong>When:</strong> ${escapeHtml(dates)}<br><strong>Venue:</strong> ${escapeHtml(venue)}<br><strong>Order:</strong> ${escapeHtml(order.orderNo)}<br><strong>Amount paid:</strong> ${escapeHtml(money(order.total, order.currency))}</div>${tickets.length ? `<h2 style="font-size:20px;margin:24px 0 8px">Your event ticket${tickets.length === 1 ? '' : 's'}</h2>${ticketHtml}<p>Keep this email available and present the QR code at check-in.</p>` : '<p>Your payment was captured. Ticket details will be sent when the event ticket is issued.</p>'}`;
  await deliver({
    user: order.user,
    subject: `Payment successful — ${eventName}`,
    text,
    html: emailShell('Payment confirmed', 'Registration & ticket details', content),
    attachments: qr.attachments,
  });
}

export async function notifyPaymentFailed(orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { user: true, event: true } });
  if (!order) return;
  const eventName = order.event?.name ?? 'your Sahaksh event';
  const { venue, dates } = eventDetails(order.event);
  const content = `<p>Hello ${escapeHtml(order.user?.name ?? 'Sahaksh League member')},</p><p>Your payment could not be completed. Your registration is <strong style="color:#a9481e">PENDING</strong> and no valid ticket has been issued yet.</p><div style="padding:16px;background:#f6f1ec;border-radius:10px"><strong>Event:</strong> ${escapeHtml(eventName)}<br><strong>When:</strong> ${escapeHtml(dates)}<br><strong>Venue:</strong> ${escapeHtml(venue)}<br><strong>Order:</strong> ${escapeHtml(order.orderNo)}<br><strong>Amount due:</strong> ${escapeHtml(money(order.total, order.currency))}</div><p>Sign in to Sahaksh League and retry payment. If your bank shows a debit, contact the event team before paying again.</p>`;
  await deliver({ user: order.user, subject: `Payment not completed | ${eventName}`, text: `SAHAKSH LEAGUE — PAYMENT NOT COMPLETED\n\nYour payment for ${eventName} was not completed. Registration remains pending and no valid ticket has been issued.\nOrder: ${order.orderNo}\nAmount due: ${money(order.total, order.currency)}\nEvent date: ${dates}\nVenue: ${venue}\nRetry payment from your Sahaksh account. If your bank shows a debit, contact the event team before paying again.`, html: emailShell('Payment not completed', 'Payment status update', content) });
}

export async function notifyRegistrationStatus(registrationId, status) {
  const registration = await prisma.eventRegistration.findUnique({ where: { id: registrationId }, include: { participant: { include: { user: true } }, event: true, ticket: true, competitions: { include: { competition: true, category: true } } } });
  const user = registration?.participant?.user;
  if (!registration || !user) return;
  const eventName = registration.event?.name ?? 'Sahaksh event';
  const { venue, dates } = eventDetails(registration.event);
  const entries = (registration.competitions ?? []).map((entry) => `${entry.competition?.name ?? 'Competition'}${entry.category?.name ? ` — ${entry.category.name}` : ''}`).join(', ') || 'Details available in your account';
  const ticket = registration.ticket;
  const qr = ticket?.status === 'VALID' ? await ticketQrAttachments([ticket]) : { attachments: [], images: [] };
  const qrImage = qr.images[0];
  const ticketHtml = ticket ? `<div style="margin-top:18px;padding:18px;background:#fffaf6;border:1px solid #e5d9d0;border-radius:10px"><strong>Ticket ${escapeHtml(ticket.ticketNo)}</strong>${qrImage ? `<div style="text-align:center;margin:12px"><img src="cid:${qrImage.cid}" width="220" height="220" alt="Scannable ticket QR code" style="background:#fff;padding:8px;border:1px solid #eaded5;border-radius:8px"></div>` : ''}</div>` : '';
  const content = `<p>Hello ${escapeHtml(user.name)},</p><p>Your registration status for <strong>${escapeHtml(eventName)}</strong> is now <strong style="color:#a9481e">${escapeHtml(status)}</strong>.</p><div style="padding:16px;background:#f6f1ec;border-radius:10px"><strong>Registration:</strong> ${escapeHtml(registration.registrationNo)}<br><strong>When:</strong> ${escapeHtml(dates)}<br><strong>Venue:</strong> ${escapeHtml(venue)}<br><strong>Competition entries:</strong> ${escapeHtml(entries)}</div>${ticketHtml}<p>${status === 'CONFIRMED' ? 'Your registration is confirmed. Present the QR ticket above at check-in.' : 'Review your Sahaksh account or contact the event team if you need help.'}</p>`;
  await deliver({ user, subject: `Registration ${String(status).toLowerCase()} | ${eventName}`, text: `SAHAKSH LEAGUE — REGISTRATION STATUS\n\nHello ${user.name},\nRegistration ${registration.registrationNo} for ${eventName} is now ${status}.\nEvent date: ${dates}\nVenue: ${venue}\nCompetition entries: ${entries}${ticket ? `\nTicket: ${ticket.ticketNo}` : ''}`, html: emailShell('Registration status update', 'Your event registration', content), attachments: qr.attachments });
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
