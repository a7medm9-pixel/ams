'use client';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Icon } from './icons';
import { installServerSnapshot, installSnapshot, markInstalled, promptInstall, refreshInstall, remindLater, subscribeInstall, type InstallWay } from './install-store';
import { Modal } from './modal';

const steps = (): Record<Exclude<InstallWay, 'prompt'>, ReactNode[]> => ({
  ios: [
    <>افتح هذه الصفحة في متصفح <b>Safari</b>.</>,
    <>اضغط زر المشاركة <b>(مربع يخرج منه سهم إلى الأعلى)</b>. إن لم يظهر، فاضغط زر النقاط الثلاث <b>•••</b> أولاً ثم «مشاركة».</>,
    <>انزل في القائمة واختر <b>«إضافة إلى الشاشة الرئيسية»</b> <span className="ltr">(Add to Home Screen)</span>.</>,
    <>اضغط <b>«إضافة»</b>. تظهر أيقونة AS GROUP على شاشة الهاتف.</>,
    <>افتح البرنامج من الأيقونة. يطلب منك تسجيل الدخول <b>في المرة الأولى</b>.</>,
  ],
  android: [
    <>افتح هذه الصفحة في متصفح <b>Chrome</b>.</>,
    <>اضغط زر النقاط الثلاث <b>⋮</b> في أعلى الشاشة.</>,
    <>اختر <b>«تثبيت التطبيق»</b> أو <b>«إضافة إلى الشاشة الرئيسية»</b>.</>,
    <>اضغط <b>«تثبيت»</b>. تظهر أيقونة AS GROUP على شاشة الهاتف، وتفتح البرنامج مباشرة.</>,
  ],
  desktop: [
    <>على الهاتف: افتح <b className="ltr">{`${window.location.host}/login`}</b> وسجّل الدخول، فيظهر لك زر التنزيل.</>,
    <>على الكمبيوتر <b>(Chrome أو Edge)</b>: اضغط أيقونة التثبيت في آخر شريط العنوان.</>,
  ],
});

export function useInstall() {
  const st = useSyncExternalStore(subscribeInstall, installSnapshot, installServerSnapshot);
  const [steps, setSteps] = useState(false);
  useEffect(refreshInstall, []);
  const start = async () => {
    if (!(await promptInstall())) setSteps(true);
  };
  return { ...st, start, steps, closeSteps: () => setSteps(false) };
}
type Install = ReturnType<typeof useInstall>;

/** Shown to every staff member who opens the system in a phone browser, until the app is on the home screen. */
export function InstallReminder({ install }: { install: Install }) {
  if (!install.remind || !install.way) return null;
  return (
    <section className="install-note" aria-label="تنزيل البرنامج على الهاتف">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/icon-192.png" alt="" width={48} height={48} />
      <div className="grow">
        <b>نزّل البرنامج على هاتفك</b>
        <div className="small">أيقونة على شاشة الهاتف تفتح البرنامج مباشرة.</div>
        <div className="row-nowrap" style={{ gap: '.5rem', marginTop: '.6rem' }}>
          <button type="button" className="btn btn-primary" onClick={install.start}>
            <Icon name="download" size={18} /> تنزيل البرنامج
          </button>
          <button type="button" className="btn btn-ghost" onClick={remindLater}>لاحقاً</button>
        </div>
      </div>
    </section>
  );
}

export function InstallSteps({ install }: { install: Install }) {
  if (!install.steps || !install.way) return null;
  const phone = install.way === 'ios' || install.way === 'android';
  const done = () => {
    markInstalled();
    install.closeSteps();
  };
  return (
    <Modal
      open
      onClose={install.closeSteps}
      title="تنزيل البرنامج على الهاتف"
      footer={
        <>
          {phone && <button type="button" className="btn btn-primary" onClick={done}>أضفته</button>}
          <button type="button" className="btn" onClick={install.closeSteps}>إغلاق</button>
        </>
      }
    >
      <ol className="install-steps">
        {steps()[install.way === 'prompt' ? 'android' : install.way].map((x, i) => <li key={i}>{x}</li>)}
      </ol>
    </Modal>
  );
}
