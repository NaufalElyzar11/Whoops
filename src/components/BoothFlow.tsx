import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  createDemoOrder,
  subscribeDemoState,
} from '../services/demoStore';
import { subscribeSingleOrder } from '../services/firestoreService';
import {
  deliverPendingOrder,
  getPendingOrder,
  newBoothOrderCode,
  newBoothOrderId,
  savePendingOrder,
  sendOrderWithoutBackup,
  type PendingOrderRecord,
} from '../services/pendingOrderQueue';
import {
  type BoothStep,
  type CapturedPhoto,
  type GoogleDriveConfig,
  type PhotoFrame,
  type PhotoboothOrder,
  type PlacedSticker,
  type ServicePackage,
  type SlotAssignment,
  type Sticker,
  type StoreSettings,
  type VoucherCode,
} from '../types';
import {
  buildComposite4R,
  captureVideoSlotFrame,
  createDemoPosePhoto,
} from '../utils/canvasEngine';
import {
  getFrameSlotCount,
  getSlotAspectRatio,
} from '../utils/frameLayouts';
import {
  appendVoucherNote,
  calculateVoucherDiscount,
  normalizeVoucherCode,
} from '../utils/voucher';
import { CameraStep, type CameraLensMode, type RetakeTarget } from './booth/CameraStep';
import { CheckoutStep } from './booth/CheckoutStep';
import { EditorStep } from './booth/EditorStep';
import { FrameStep } from './booth/FrameStep';
import { PreviewStep } from './booth/PreviewStep';
import { SessionTimeoutModal } from './booth/SessionTimeoutModal';
import { WelcomeStep } from './booth/WelcomeStep';
import { PendingOrdersPanel, usePendingOrderSync } from './booth/PendingOrdersPanel';

interface BoothFlowProps {
  step: BoothStep;
  setStep: (step: BoothStep) => void;
  packages: ServicePackage[];
  vouchers: VoucherCode[];
  frames: PhotoFrame[];
  stickers: Sticker[];
  settings: StoreSettings;
  catalogSynced: boolean;
  preferDemoCatalog: boolean;
  cloudGDriveConfig: Pick<GoogleDriveConfig, 'webAppUrl' | 'rootFolderId'> | null;
  isSessionExpired: boolean;
  canExtendOnce: boolean;
  onStartSessionTimer: () => void;
  onExtendOneMinute: () => void;
  onContinueWithGraceTime: () => void;
  onOrderSubmittedChange: (submitted: boolean) => void;
  onResetSessionTimer: () => void;
  onSelectedPackageChange: (pkgName: string | null) => void;
}

const NORMAL_SOFTWARE_ZOOM = 1.45;
/** After a failed send, the guest gets this long to retry on-screen before background sync takes over. */
const ACTIVE_ORDER_GRACE_MS = 3 * 60_000;

interface ZoomCapableTrackCapabilities extends MediaTrackCapabilities {
  zoom?: { min?: number; max?: number; step?: number };
}

function classifyFrontCameraDevices(devices: MediaDeviceInfo[]): {
  normalId: string | null;
  wideId: string | null;
} {
  const videos = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
  const frontish = videos.filter((d) => {
    const label = d.label.toLowerCase();
    return (
      !label.includes('back') &&
      !label.includes('rear') &&
      !label.includes('environment')
    );
  });
  const pool = frontish.length > 0 ? frontish : videos;
  const isUltraWide = (label: string) => /ultra\s*-?\s*wide|0\.5x/i.test(label);

  const wideDev = pool.find((d) => isUltraWide(d.label)) || null;
  const normalDev = pool.find((d) => !isUltraWide(d.label)) || null;

  return {
    normalId: normalDev?.deviceId || null,
    wideId: wideDev?.deviceId || null,
  };
}

const createInitialAssignments = (slotCount = 6): SlotAssignment[] =>
  Array.from({ length: slotCount }, (_, i) => ({
    slotIndex: i,
    photoId: null,
    filter: 'original',
    brightness: 0,
    mirrored: false,
  }));

export function BoothFlow({
  step,
  setStep,
  packages,
  vouchers,
  frames,
  stickers,
  settings,
  catalogSynced,
  preferDemoCatalog,
  cloudGDriveConfig: _cloudGDriveConfig,
  isSessionExpired,
  canExtendOnce,
  onStartSessionTimer,
  onExtendOneMinute,
  onContinueWithGraceTime,
  onOrderSubmittedChange,
  onResetSessionTimer,
  onSelectedPackageChange,
}: BoothFlowProps) {
  const [selectedPkgId, setSelectedPkgId] = useState<string | null>(null);
  const [selectedFrameId, setSelectedFrameId] = useState<string | null>(null);
  const [photos, setPhotos] = useState<CapturedPhoto[]>([]);
  const [assignments, setAssignments] = useState<SlotAssignment[]>(createInitialAssignments);
  const [selectedTrayPhotoId, setSelectedTrayPhotoId] = useState<string | null>(null);
  const [selectedSlotIndex, setSelectedSlotIndex] = useState<number>(0);
  const [placedStickers, setPlacedStickers] = useState<PlacedSticker[]>([]);

  const [mirrorPreview, setMirrorPreview] = useState(true);
  const [saveMirrored, setSaveMirrored] = useState(true);
  const [cameraLensMode, setCameraLensMode] = useState<CameraLensMode>('normal');
  const [softwareZoom, setSoftwareZoom] = useState<number>(NORMAL_SOFTWARE_ZOOM);
  const [camStatusMsg, setCamStatusMsg] = useState('Memuat kamera...');
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraRetryTick, setCameraRetryTick] = useState(0);
  const [countdownVal, setCountdownVal] = useState<number | null>(null);
  const [shutterFlash, setShutterFlash] = useState(false);
  const [retakeTarget, setRetakeTarget] = useState<RetakeTarget | null>(null);
  const [lastCapturedId, setLastCapturedId] = useState<string | null>(null);

  const [wantsPrintOpt, setWantsPrintOpt] = useState(false);
  const [doodleNotes, setDoodleNotes] = useState('');
  const [appliedVoucherCode, setAppliedVoucherCode] = useState<string | null>(null);
  const [finalCompositePng, setFinalCompositePng] = useState<string | null>(null);
  const [previewThumbUrl, setPreviewThumbUrl] = useState<string>('');
  const [isCompositing, setIsCompositing] = useState(false);

  const [isSubmittingOrder, setIsSubmittingOrder] = useState(false);
  const [submitStage, setSubmitStage] = useState<string | null>(null);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [currentOrderId, setCurrentOrderId] = useState<string | null>(null);
  const [orderSyncMode, setOrderSyncMode] = useState<'cloud' | 'local-demo'>('cloud');
  const [liveOrder, setLiveOrder] = useState<PhotoboothOrder | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine !== false
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const countdownTimerRef = useRef<number | null>(null);
  const retakeTargetRef = useRef<RetakeTarget | null>(null);
  /** The order this guest last tried to send (backed up on the iPad) while it is not yet confirmed. */
  const activePendingOrderRef = useRef<{
    orderId: string;
    orderCode: string;
    capturedAt: string;
    lastTriedAt: number;
    backedUp: boolean;
  } | null>(null);
  const softwareZoomRef = useRef<number>(NORMAL_SOFTWARE_ZOOM);
  const cameraDevicesRef = useRef<{ normalId: string | null; wideId: string | null }>({
    normalId: null,
    wideId: null,
  });
  const activeCameraDeviceIdRef = useRef<string | null>(null);

  useEffect(() => {
    softwareZoomRef.current = softwareZoom;
  }, [softwareZoom]);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  useEffect(() => {
    retakeTargetRef.current = retakeTarget;
  }, [retakeTarget]);

  // Block new sessions until the booth really talks to the cashier server: an order made from a
  // stale/default catalog can be rejected by Firestore later and never reach the cashier.
  const [syncWaitExpired, setSyncWaitExpired] = useState(false);
  useEffect(() => {
    if (catalogSynced) {
      setSyncWaitExpired(false);
      return;
    }
    const t = window.setTimeout(() => setSyncWaitExpired(true), 12000);
    return () => window.clearTimeout(t);
  }, [catalogSynced]);
  const serverStatus: 'ready' | 'connecting' | 'offline' | 'demo' = catalogSynced
    ? 'ready'
    : !syncWaitExpired
      ? 'connecting'
      : preferDemoCatalog
        ? 'demo'
        : 'offline';

  const activePkgs = packages.filter((p) => p.isActive);
  const activeFrames = frames.filter((f) => f.active);
  const activeStickers = stickers.filter((st) => st.active && st.imageData);
  const selectedPkg =
    packages.find((p) => p.id === selectedPkgId) || activePkgs[0] || null;
  const selectedFrame = frames.find((f) => f.id === selectedFrameId) || null;
  const frameSlotCount = getFrameSlotCount(selectedFrame);
  const slotAspectRatio = getSlotAspectRatio(selectedFrame);
  const appliedVoucher = appliedVoucherCode
    ? vouchers.find((v) => v.isActive && v.code === appliedVoucherCode) || null
    : null;

  useEffect(() => {
    if (step === 'checkout' && selectedPkg) {
      onSelectedPackageChange(selectedPkg.name);
    } else {
      onSelectedPackageChange(null);
    }
  }, [selectedPkg, step, onSelectedPackageChange]);

  const clearCountdownTimer = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    setCountdownVal(null);
  }, []);

  const stopCamera = useCallback(() => {
    clearCountdownTimer();
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraReady(false);
  }, [clearCountdownTimer]);

  const applyLensModeToStream = useCallback(
    async (stream: MediaStream, mode: CameraLensMode, hasDistinctPhysicalLens: boolean) => {
      if (hasDistinctPhysicalLens) {
        setSoftwareZoom(1);
        return;
      }

      const track = stream.getVideoTracks()[0];
      const caps =
        track && typeof track.getCapabilities === 'function'
          ? (track.getCapabilities() as ZoomCapableTrackCapabilities)
          : null;

      if (
        track &&
        caps?.zoom &&
        typeof caps.zoom.min === 'number' &&
        typeof caps.zoom.max === 'number' &&
        caps.zoom.max > caps.zoom.min
      ) {
        const minZ = caps.zoom.min;
        const maxZ = caps.zoom.max;
        const targetZoom =
          mode === 'wide'
            ? minZ
            : minZ < 1
              ? Math.min(maxZ, 1)
              : Math.min(maxZ, NORMAL_SOFTWARE_ZOOM);
        try {
          await track.applyConstraints({
            advanced: [{ zoom: targetZoom } as MediaTrackConstraintSet],
          });
          setSoftwareZoom(1);
          return;
        } catch {
          // Fall back to crisp optical center-crop if hardware zoom constraint is rejected
        }
      }

      setSoftwareZoom(mode === 'wide' ? 1 : NORMAL_SOFTWARE_ZOOM);
    },
    []
  );

  // Manage camera stream lifecycle cleanly on camera step and timeout
  useEffect(() => {
    if (step !== 'camera' || isSessionExpired) {
      stopCamera();
      return;
    }

    let cancelled = false;
    setCameraError(null);
    setCameraReady(false);

    const openUserStream = async (preferredDeviceId?: string | null): Promise<MediaStream> => {
      const baseConstraint: MediaTrackConstraints = preferredDeviceId
        ? { deviceId: { exact: preferredDeviceId } }
        : { facingMode: 'user' };
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: { ...baseConstraint, width: { ideal: 1920 }, height: { ideal: 1440 } },
          audio: false,
        });
      } catch {
        return await navigator.mediaDevices.getUserMedia({
          video: { ...baseConstraint, width: { ideal: 1280 }, height: { ideal: 960 } },
          audio: false,
        });
      }
    };

    const initCamera = async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        const msg =
          'Browser ini belum mendukung akses kamera. Pastikan situs memakai HTTPS dan izinkan akses kamera.';
        setCameraError(msg);
        setCamStatusMsg(msg);
        return;
      }

      try {
        stopCamera();
        const known = cameraDevicesRef.current;
        const knownDistinct = Boolean(
          known.normalId && known.wideId && known.normalId !== known.wideId
        );
        const preferredId = knownDistinct
          ? cameraLensMode === 'wide'
            ? known.wideId
            : known.normalId
          : null;

        let stream = await openUserStream(preferredId);
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        let hasDistinctPhysicalLens = knownDistinct;
        if (navigator.mediaDevices.enumerateDevices) {
          try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            const classified = classifyFrontCameraDevices(devices);
            cameraDevicesRef.current = classified;
            hasDistinctPhysicalLens = Boolean(
              classified.normalId &&
                classified.wideId &&
                classified.normalId !== classified.wideId
            );

            const activeTrackDeviceId =
              stream.getVideoTracks()[0]?.getSettings?.().deviceId || null;
            const desiredId =
              cameraLensMode === 'wide' ? classified.wideId : classified.normalId;

            if (
              hasDistinctPhysicalLens &&
              desiredId &&
              activeTrackDeviceId &&
              desiredId !== activeTrackDeviceId
            ) {
              stream.getTracks().forEach((t) => t.stop());
              stream = await openUserStream(desiredId);
              if (cancelled) {
                stream.getTracks().forEach((t) => t.stop());
                return;
              }
            }
          } catch {
            // Keep initial stream if enumerateDevices is restricted
          }
        }

        streamRef.current = stream;
        activeCameraDeviceIdRef.current =
          stream.getVideoTracks()[0]?.getSettings?.().deviceId || null;

        await applyLensModeToStream(stream, cameraLensMode, hasDistinctPhysicalLens);
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        setCameraReady(true);
        setCameraError(null);
        setCamStatusMsg(
          'Kamera aktif (rasio sudah pas slot frame). Pilih lensa Normal (1x) atau Wide (0.5x), lalu tekan CAPTURE (3s).'
        );
      } catch {
        if (cancelled) return;
        const msg =
          'Izin kamera ditolak atau kamera depan sedang dipakai aplikasi lain. Izinkan kamera di Safari lalu tekan Muat Ulang Kamera.';
        setCameraError(msg);
        setCamStatusMsg(msg);
      }
    };

    initCamera();

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [step, isSessionExpired, cameraRetryTick, stopCamera, applyLensModeToStream]);

  const handleChangeCameraLensMode = useCallback(
    (nextMode: CameraLensMode) => {
      setCameraLensMode(nextMode);
      const stream = streamRef.current;
      if (!stream) return;

      const classified = cameraDevicesRef.current;
      const hasDistinctPhysicalLens = Boolean(
        classified.normalId &&
          classified.wideId &&
          classified.normalId !== classified.wideId
      );
      const desiredId = nextMode === 'wide' ? classified.wideId : classified.normalId;

      if (
        hasDistinctPhysicalLens &&
        desiredId &&
        desiredId !== activeCameraDeviceIdRef.current
      ) {
        setCameraRetryTick((n) => n + 1);
        return;
      }

      void applyLensModeToStream(stream, nextMode, hasDistinctPhysicalLens);
    },
    [applyLensModeToStream]
  );

  // Keep ticket order status synced from both local Demo Store and Cloud Firestore
  useEffect(() => {
    if (!currentOrderId) {
      setLiveOrder(null);
      onOrderSubmittedChange(false);
      return;
    }
    onOrderSubmittedChange(true);

    const mergeLiveOrder = (incoming: PhotoboothOrder | null) => {
      if (!incoming) return;
      setLiveOrder((prev) => {
        if (prev?.paymentStatus === 'VERIFIED' && incoming.paymentStatus !== 'VERIFIED') {
          return prev;
        }
        return incoming;
      });
    };

    const unsubDemo = subscribeDemoState((state) => {
      const found = state.orders.find((o) => o.id === currentOrderId) || null;
      mergeLiveOrder(found);
    });
    const unsubCloud =
      orderSyncMode === 'cloud' || catalogSynced
        ? subscribeSingleOrder(currentOrderId, (ord) => {
            mergeLiveOrder(ord);
          })
        : () => {};

    return () => {
      unsubDemo();
      unsubCloud();
    };
  }, [currentOrderId, orderSyncMode, catalogSynced, onOrderSubmittedChange]);

  const resetAllSessionState = useCallback(() => {
    stopCamera();
    setSelectedPkgId(null);
    setSelectedFrameId(null);
    setPhotos([]);
    setAssignments(createInitialAssignments());
    setSelectedTrayPhotoId(null);
    setSelectedSlotIndex(0);
    setPlacedStickers([]);
    setWantsPrintOpt(false);
    setDoodleNotes('');
    setAppliedVoucherCode(null);
    setFinalCompositePng(null);
    setPreviewThumbUrl('');
    setCurrentOrderId(null);
    setOrderSyncMode('cloud');
    setSubmitStage(null);
    setLiveOrder(null);
    setOrderError(null);
    setRetakeTarget(null);
    setLastCapturedId(null);
    activePendingOrderRef.current = null;
  }, [stopCamera]);

  // Google Drive upload is done only by the cashier/admin device (one uploader = no duplicate or
  // stale files). The booth just sends the HD order to Firestore as fast as possible.

  const handleStartNewSession = () => {
    resetAllSessionState();
    onStartSessionTimer();
    setStep('frame');
  };

  const handleResetToWelcome = useCallback(() => {
    resetAllSessionState();
    onResetSessionTimer();
    setStep('welcome');
  }, [resetAllSessionState, onResetSessionTimer, setStep]);

  const handleChooseFrame = (frame: PhotoFrame) => {
    const targetCount = getFrameSlotCount(frame);
    setSelectedFrameId(frame.id);
    setAssignments((prev) =>
      Array.from({ length: targetCount }, (_, i) => {
        const existing = prev[i];
        return existing
          ? { ...existing, slotIndex: i }
          : {
              slotIndex: i,
              photoId: null,
              filter: 'original',
              brightness: 0,
              mirrored: false,
            };
      })
    );
    setSelectedSlotIndex((prevIdx) => (prevIdx < targetCount ? prevIdx : 0));
    setStep('camera');
  };

  const commitCapturedDataUrl = useCallback((dataUrl: string) => {
    const activeRetake = retakeTargetRef.current;
    if (activeRetake) {
      setPhotos((prev) =>
        prev.map((p) => (p.id === activeRetake.photoId ? { ...p, dataUrl } : p))
      );
      setLastCapturedId(activeRetake.photoId);
      return;
    }

    const newId = `p-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    setPhotos((prev) => [...prev, { id: newId, dataUrl }]);
    setLastCapturedId(newId);
  }, []);

  const captureDemoPose = () => {
    const activeRetake = retakeTargetRef.current;
    const poseNum = activeRetake
      ? Math.max(1, photos.findIndex((p) => p.id === activeRetake.photoId) + 1)
      : photos.length + 1;
    // Slightly vary demo pose index when retaking so replacement is immediately obvious
    const variantNum = activeRetake ? poseNum + 1 : poseNum;
    commitCapturedDataUrl(createDemoPosePhoto(variantNum, slotAspectRatio));
  };

  const captureDemoSixAndProceed = () => {
    setPhotos((prev) => {
      const next = [...prev];
      while (next.length < frameSlotCount) {
        const idx = next.length + 1;
        next.push({
          id: `p-${Date.now()}-${idx}`,
          dataUrl: createDemoPosePhoto(idx, slotAspectRatio),
        });
      }
      return next;
    });
    setRetakeTarget(null);
    setLastCapturedId(null);
    stopCamera();
    setStep('editor');
  };

  const captureWithCountdown = () => {
    if (countdownTimerRef.current !== null || countdownVal !== null) return;
    const video = videoRef.current;
    if (!streamRef.current || !video || !video.videoWidth) {
      captureDemoPose();
      return;
    }

    let count = 3;
    setCountdownVal(count);
    countdownTimerRef.current = window.setInterval(() => {
      count -= 1;
      if (count > 0) {
        setCountdownVal(count);
      } else {
        clearCountdownTimer();
        setShutterFlash(true);
        window.setTimeout(() => setShutterFlash(false), 220);

        const dataUrl = captureVideoSlotFrame(
          video,
          saveMirrored,
          slotAspectRatio,
          softwareZoomRef.current
        );
        if (dataUrl) {
          commitCapturedDataUrl(dataUrl);
        }
      }
    }, 1000);
  };

  const handleStartRetakePhoto = (photoId: string, slotNumber?: number, returnToEditor = false) => {
    setRetakeTarget({ photoId, slotNumber, returnToEditor });
  };

  const handleDeletePhoto = (photoId: string) => {
    setPhotos((prev) => prev.filter((item) => item.id !== photoId));
    setAssignments((prev) =>
      prev.map((a) => (a.photoId === photoId ? { ...a, photoId: null } : a))
    );
    if (retakeTarget?.photoId === photoId) setRetakeTarget(null);
    if (lastCapturedId === photoId) setLastCapturedId(null);
    if (selectedTrayPhotoId === photoId) setSelectedTrayPhotoId(null);
  };

  const handleClearAllPhotos = () => {
    setPhotos([]);
    setAssignments(createInitialAssignments(frameSlotCount));
    setRetakeTarget(null);
    setLastCapturedId(null);
    setSelectedTrayPhotoId(null);
  };

  const placeTrayPhotoInSlot = useCallback((photoId: string, targetSlot: number) => {
    setAssignments((prev) =>
      prev.map((a) => (a.slotIndex === targetSlot ? { ...a, photoId } : a))
    );
    setSelectedTrayPhotoId(null);
    setSelectedSlotIndex(targetSlot);
  }, []);

  const swapSlots = useCallback((fromSlot: number, toSlot: number) => {
    if (fromSlot === toSlot) return;
    setAssignments((prev) => {
      const next = [...prev];
      const fromData = next[fromSlot];
      const targetData = next[toSlot];
      next[toSlot] = { ...fromData, slotIndex: toSlot };
      next[fromSlot] = { ...targetData, slotIndex: fromSlot };
      return next;
    });
    setSelectedSlotIndex(toSlot);
  }, []);

  const handleDropSlot = (targetSlot: number, e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    try {
      const payload = JSON.parse(e.dataTransfer.getData('text/plain'));
      if (payload.type === 'tray' && payload.photoId) {
        placeTrayPhotoInSlot(payload.photoId, targetSlot);
      } else if (payload.type === 'slot' && typeof payload.fromSlot === 'number') {
        swapSlots(payload.fromSlot, targetSlot);
      }
    } catch {
      // Ignore malformed drag payload
    }
  };

  const handleClickSlot = (slotIndex: number) => {
    if (selectedTrayPhotoId) {
      placeTrayPhotoInSlot(selectedTrayPhotoId, slotIndex);
    } else {
      setSelectedSlotIndex(slotIndex);
    }
  };

  const updateCurrentSlot = (patch: Partial<SlotAssignment>) => {
    setAssignments((prev) =>
      prev.map((a) => (a.slotIndex === selectedSlotIndex ? { ...a, ...patch } : a))
    );
  };

  const applyStyleToAllSlots = () => {
    const cur = assignments[selectedSlotIndex];
    setAssignments((prev) =>
      prev.map((a) =>
        a.photoId
          ? {
              ...a,
              filter: cur.filter,
              brightness: cur.brightness,
              mirrored: cur.mirrored,
            }
          : a
      )
    );
  };

  const resetCurrentSlot = () => {
    updateCurrentSlot({ filter: 'original', brightness: 0, mirrored: false });
  };

  const clearCurrentSlot = () => {
    updateCurrentSlot({ photoId: null, filter: 'original', brightness: 0, mirrored: false });
  };

  const renderCompositeAndPreview = async (customAssignments?: SlotAssignment[]) => {
    const targetFrame = selectedFrame || activeFrames[0];
    if (!targetFrame) return;
    if (!selectedFrame) setSelectedFrameId(targetFrame.id);

    setStep('preview');
    setIsCompositing(true);
    setFinalCompositePng(null);
    try {
      const { fullPngDataUrl, previewThumbUrl: thumb } = await buildComposite4R(
        photos,
        customAssignments || assignments,
        targetFrame,
        placedStickers
      );
      setFinalCompositePng(fullPngDataUrl);
      setPreviewThumbUrl(thumb);
    } catch (err) {
      console.error('Composite render error:', err);
    } finally {
      setIsCompositing(false);
    }
  };

  const handleTimeoutProceedToPreview = () => {
    if (photos.length === 0) {
      handleResetToWelcome();
      return;
    }
    // Recover unfilled slots only when the guest confirms advancing after session timeout
    const recoveredAssignments = assignments.map((a, idx) =>
      a.photoId ? a : { ...a, photoId: photos[idx % photos.length].id }
    );
    setAssignments(recoveredAssignments);
    onContinueWithGraceTime();
    renderCompositeAndPreview(recoveredAssignments);
  };

  const handleSelectPackage = (pkg: ServicePackage) => {
    setSelectedPkgId(pkg.id);
    setWantsPrintOpt(pkg.includesPrint);
  };

  const handleApplyVoucher = (rawCode: string): { ok: boolean; error?: string } => {
    const clean = normalizeVoucherCode(rawCode);
    if (!clean) {
      return { ok: false, error: 'Masukkan kode voucher terlebih dahulu.' };
    }
    const found = vouchers.find((v) => v.code === clean);
    if (!found) {
      return { ok: false, error: `Kode "${clean}" tidak ditemukan.` };
    }
    if (!found.isActive) {
      return { ok: false, error: `Voucher "${clean}" sedang tidak aktif.` };
    }
    setAppliedVoucherCode(found.code);
    return { ok: true };
  };

  const handleSubmitOrder = async () => {
    const pkgToSubmit = selectedPkg || activePkgs[0];
    const frameToSubmit = selectedFrame || activeFrames[0];
    if (!pkgToSubmit || !frameToSubmit || !finalCompositePng) return;
    if (isSubmittingOrder) return;

    setIsSubmittingOrder(true);
    setSubmitStage('Menyiapkan pesanan...');
    setOrderError(null);
    const effectivePrint = pkgToSubmit.includesPrint || wantsPrintOpt;
    const printFee = effectivePrint ? settings.printAddonPrice : 0;
    const subtotal = pkgToSubmit.digitalPrice + printFee;
    const discountAmount = calculateVoucherDiscount(subtotal, appliedVoucher);
    const totalAmount = Math.max(0, subtotal - discountAmount);
    const notesWithVoucher = appendVoucherNote(doodleNotes, appliedVoucher, discountAmount);

    const previousAttempt = activePendingOrderRef.current;
    // Retries keep the same id: Firestore resumes a half-finished upload instead of duplicating it.
    let orderId = previousAttempt?.orderId || newBoothOrderId();
    let orderCode = previousAttempt?.orderCode || newBoothOrderCode();

    const rawPhotosPayload = photos.map((photo, idx) => ({
      filename: `Pose-${String(idx + 1).padStart(2, '0')}.jpg`,
      dataUrl: photo.dataUrl,
    }));

    const mustSyncCloud = !preferDemoCatalog;

    const persistOrder = async (): Promise<{
      mode: 'cloud' | 'local-demo';
      confirmedOrder: PhotoboothOrder;
    }> => {
      if (mustSyncCloud) {
        // 1) Back up the full order on this iPad BEFORE touching the network.
        const capturedAt = previousAttempt?.capturedAt || new Date().toISOString();
        const backup: PendingOrderRecord = {
          orderId,
          orderCode,
          pkg: pkgToSubmit,
          frameId: frameToSubmit.id,
          wantsPrint: effectivePrint,
          doodleNotes: notesWithVoucher,
          totalAmount,
          fullPngDataUrl: finalCompositePng,
          previewThumbUrl,
          rawPhotos: rawPhotosPayload,
          capturedAt,
          attempts: 0,
        };
        let backedUp = false;
        try {
          await savePendingOrder(backup);
          backedUp = true;
        } catch (backupErr) {
          console.warn('iPad backup of order failed (continuing with direct send):', backupErr);
        }
        activePendingOrderRef.current = {
          orderId,
          orderCode,
          capturedAt,
          lastTriedAt: Date.now(),
          backedUp,
        };

        // 2) Send it (resumes partial uploads; re-files under a new id if the old one collides).
        const onStage = (stage: string) => setSubmitStage(stage);
        let delivered = backedUp
          ? await deliverPendingOrder(orderId, onStage)
          : await sendOrderWithoutBackup(backup, onStage);
        if (!delivered) {
          // Background sync delivered this backup a moment ago: re-check it on the server (fast resume).
          delivered = await sendOrderWithoutBackup(backup, onStage);
        }
        orderId = delivered.orderId;
        orderCode = delivered.orderCode;
        activePendingOrderRef.current = null;

        const nowIso = new Date().toISOString();
        const confirmedOrder: PhotoboothOrder = {
          id: orderId,
          orderCode,
          packageId: pkgToSubmit.id,
          packageName: pkgToSubmit.name.slice(0, 80),
          frameId: frameToSubmit.id,
          includesDoodle: pkgToSubmit.includesDoodle,
          wantsPrint: effectivePrint,
          doodleNotes: notesWithVoucher.trim().slice(0, 300),
          totalAmount,
          paymentStatus: 'PENDING_VERIFICATION',
          printStatus: effectivePrint ? 'QUEUED' : 'NOT_APPLICABLE',
          workflowStatus: 'Waiting for Payment',
          previewThumbUrl,
          originalChunks: 1,
          finalChunks: 0,
          doodleDone: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        return { mode: 'cloud', confirmedOrder };
      }

      // Explicit single-device local demo mode
      setSubmitStage('Menyimpan pesanan ke mode demo lokal...');
      const localOrder = await createDemoOrder({
        orderId,
        orderCode,
        pkg: pkgToSubmit,
        frameId: frameToSubmit.id,
        wantsPrint: effectivePrint,
        doodleNotes: notesWithVoucher,
        totalAmount,
        previewThumbUrl,
        fullPngDataUrl: finalCompositePng,
        rawPhotos: rawPhotosPayload,
      });

      return { mode: 'local-demo', confirmedOrder: localOrder };
    };

    try {
      const { mode, confirmedOrder } = await persistOrder();
      setOrderSyncMode(mode);
      setLiveOrder(confirmedOrder);
      setCurrentOrderId(confirmedOrder.id);
    } catch (err) {
      console.error('Order submission failed:', err);
      const baseMessage =
        err instanceof Error && err.message
          ? err.message
          : 'Gagal mengirim pesanan ke meja kasir. Periksa Wi-Fi lalu coba lagi.';
      const active = activePendingOrderRef.current;
      if (active) active.lastTriedAt = Date.now();
      const message = active?.backedUp
        ? `${baseMessage} Foto sudah dicadangkan di iPad ini (kode ${active.orderCode}) dan akan dikirim ulang otomatis ke kasir saat Wi-Fi kembali.`
        : baseMessage;
      setOrderError(message);
    } finally {
      setIsSubmittingOrder(false);
      setSubmitStage(null);
    }
  };

  // Keep latest values for the background sync callbacks.
  const handleSubmitOrderRef = useRef(handleSubmitOrder);
  handleSubmitOrderRef.current = handleSubmitOrder;
  const checkoutStateRef = useRef({ step, orderError, isSubmittingOrder, currentOrderId });
  checkoutStateRef.current = { step, orderError, isSubmittingOrder, currentOrderId };

  const pendingSync = usePendingOrderSync({
    enabled: !preferDemoCatalog,
    getSkipOrderId: () => {
      const active = activePendingOrderRef.current;
      if (!active) return null;
      return Date.now() - active.lastTriedAt < ACTIVE_ORDER_GRACE_MS ? active.orderId : null;
    },
    onAfterSweep: () => {
      // If background sync delivered the order still shown with an error on checkout,
      // re-run the submit so the screen moves on to the payment QR (fast resume, no duplicate).
      const active = activePendingOrderRef.current;
      const st = checkoutStateRef.current;
      if (
        !active?.backedUp ||
        st.step !== 'checkout' ||
        !st.orderError ||
        st.isSubmittingOrder ||
        st.currentOrderId
      ) {
        return;
      }
      void getPendingOrder(active.orderId)
        .then((rec) => {
          if (!rec && activePendingOrderRef.current?.orderId === active.orderId) {
            void handleSubmitOrderRef.current();
          }
        })
        .catch(() => {});
    },
  });

  const renderStepContent = () => {
    if (step === 'welcome') {
      return (
        <WelcomeStep
          activeFrames={activeFrames}
          onStartSession={handleStartNewSession}
          serverStatus={serverStatus}
        />
      );
    }

    if (step === 'frame') {
      return (
        <FrameStep
          activeFrames={activeFrames}
          selectedFrameId={selectedFrameId}
          onSelectFrame={handleChooseFrame}
        />
      );
    }

    if (step === 'camera') {
      return (
        <CameraStep
          photos={photos}
          requiredPhotoCount={frameSlotCount}
          slotAspectRatio={slotAspectRatio}
          mirrorPreview={mirrorPreview}
          setMirrorPreview={setMirrorPreview}
          saveMirrored={saveMirrored}
          setSaveMirrored={setSaveMirrored}
          cameraLensMode={cameraLensMode}
          onChangeCameraLensMode={handleChangeCameraLensMode}
          previewZoom={softwareZoom}
          countdownVal={countdownVal}
          shutterFlash={shutterFlash}
          camStatusMsg={camStatusMsg}
          cameraReady={cameraReady}
          cameraError={cameraError}
          videoRef={videoRef}
          retakeTarget={retakeTarget}
          lastCapturedId={lastCapturedId}
          onDismissReview={() => setLastCapturedId(null)}
          onRetryCamera={() => setCameraRetryTick((n) => n + 1)}
          onCaptureWithCountdown={captureWithCountdown}
          onCaptureDemoPose={captureDemoPose}
          onCaptureDemoSixAndProceed={captureDemoSixAndProceed}
          onStartRetakePhoto={(photoId) => handleStartRetakePhoto(photoId)}
          onCancelRetake={() => setRetakeTarget(null)}
          onDeletePhoto={handleDeletePhoto}
          onClearAllPhotos={handleClearAllPhotos}
          onProceedToEditor={() => {
            setRetakeTarget(null);
            setLastCapturedId(null);
            stopCamera();
            setStep('editor');
          }}
        />
      );
    }

    if (step === 'editor' && selectedFrame) {
      return (
        <EditorStep
          selectedFrame={selectedFrame}
          slotAspectRatio={slotAspectRatio}
          photos={photos}
          assignments={assignments}
          selectedTrayPhotoId={selectedTrayPhotoId}
          setSelectedTrayPhotoId={setSelectedTrayPhotoId}
          selectedSlotIndex={selectedSlotIndex}
          setSelectedSlotIndex={setSelectedSlotIndex}
          onClickSlot={handleClickSlot}
          onDropSlot={handleDropSlot}
          onPlaceTrayPhotoInSlot={placeTrayPhotoInSlot}
          onSwapSlots={swapSlots}
          onUpdateSlot={updateCurrentSlot}
          onApplyStyleToAllSlots={applyStyleToAllSlots}
          onResetCurrentSlot={resetCurrentSlot}
          onClearCurrentSlot={clearCurrentSlot}
          onAddMorePhotos={() => {
            setRetakeTarget(null);
            setLastCapturedId(null);
            setStep('camera');
          }}
          onRetakeSlotPhoto={(photoId, slotIndex) => {
            setLastCapturedId(null);
            handleStartRetakePhoto(photoId, slotIndex + 1, true);
            setStep('camera');
          }}
          onGoFinalPreview={() => renderCompositeAndPreview()}
          stickers={activeStickers}
          placedStickers={placedStickers}
          setPlacedStickers={setPlacedStickers}
        />
      );
    }

    if (step === 'preview' && selectedFrame) {
      return (
        <PreviewStep
          selectedFrame={selectedFrame}
          finalCompositePng={finalCompositePng}
          isCompositing={isCompositing}
          onEditAgain={() => setStep('editor')}
          onConfirmPhoto={() => {
            if (!selectedPkgId && activePkgs[0]) {
              setSelectedPkgId(activePkgs[0].id);
              setWantsPrintOpt(activePkgs[0].includesPrint);
            }
            setStep('checkout');
          }}
        />
      );
    }

    if (step === 'checkout') {
      return (
        <CheckoutStep
          activePkgs={activePkgs}
          selectedPkg={selectedPkg}
          onSelectPackage={handleSelectPackage}
          wantsPrintOpt={wantsPrintOpt}
          setWantsPrintOpt={setWantsPrintOpt}
          doodleNotes={doodleNotes}
          setDoodleNotes={setDoodleNotes}
          appliedVoucher={appliedVoucher}
          onApplyVoucher={handleApplyVoucher}
          onRemoveVoucher={() => setAppliedVoucherCode(null)}
          settings={settings}
          finalCompositePng={finalCompositePng}
          isSubmittingOrder={isSubmittingOrder}
          submitStage={submitStage}
          orderError={orderError}
          isOnline={isOnline}
          orderSyncMode={orderSyncMode}
          currentOrderId={currentOrderId}
          liveOrder={liveOrder}
          bgGdriveStatus="idle"
          bgGdriveProgress={null}
          onSubmitOrder={handleSubmitOrder}
          onResetBoothNow={handleResetToWelcome}
        />
      );
    }

    return null;
  };

  return (
    <div className={step === 'editor' ? 'md:h-full' : ''}>
      <AnimatePresence mode="wait">
        <motion.div
          key={step}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -8 }}
          transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          className={step === 'editor' ? 'md:h-full' : ''}
        >
          {renderStepContent()}
        </motion.div>
      </AnimatePresence>

      {step === 'welcome' && (
        <PendingOrdersPanel
          pendingOrders={pendingSync.pendingOrders}
          syncing={pendingSync.syncing}
          busyOrderId={pendingSync.busyOrderId}
          isOnline={isOnline}
          onRetryAll={() => void pendingSync.retryAll()}
          onRetryOne={(id) => void pendingSync.retryOne(id)}
          onDownloadBackup={(id) => void pendingSync.downloadBackup(id)}
          onRemove={(id) => void pendingSync.removeOne(id)}
        />
      )}

      {isSessionExpired &&
        step !== 'welcome' &&
        !currentOrderId &&
        !isSubmittingOrder &&
        !orderError && (
        <SessionTimeoutModal
          hasPhotos={photos.length > 0}
          canExtendOnce={canExtendOnce}
          onProceedToPreview={handleTimeoutProceedToPreview}
          onExtendOneMinute={onExtendOneMinute}
          onResetToWelcome={handleResetToWelcome}
        />
      )}
    </div>
  );
}
