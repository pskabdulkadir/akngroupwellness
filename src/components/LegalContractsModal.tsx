import React, { useState } from 'react';
import { 
  X, 
  FileText, 
  ShieldCheck, 
  Scale, 
  AlertTriangle, 
  CheckCircle2, 
  Building2, 
  UserCheck, 
  Lock,
  CreditCard,
  Ban,
  HelpCircle,
  Phone,
  Mail,
  Printer
} from 'lucide-react';
import { ADMIN_PHONE, ADMIN_EMAILS } from '../utils/authManager';
import { COMPANY_IDENTITY } from '../config/companyIdentity';

export type LegalContractTab = 'preInfo' | 'distanceSale' | 'cancellationRefund' | 'terms' | 'kvkk';

interface LegalContractsModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: LegalContractTab;
}

export const LegalContractsModal: React.FC<LegalContractsModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'preInfo',
}) => {
  const [activeTab, setActiveTab] = useState<LegalContractTab>(initialTab);

  if (!isOpen) return null;

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/95 backdrop-blur-xl animate-fade-in overflow-y-auto">
      <div className="relative w-full max-w-5xl bg-slate-900 border border-emerald-500/50 rounded-3xl p-4 sm:p-7 shadow-2xl shadow-emerald-950/80 space-y-4 sm:space-y-5 max-h-[94vh] flex flex-col overflow-hidden">
        
        {/* Top Header */}
        <div className="flex items-center justify-between gap-3 shrink-0 pb-3 border-b border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-400 flex items-center justify-center shrink-0">
              <Scale className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base sm:text-xl font-bold text-slate-100">
                  Yasal Sözleşmeler & Tüketici Bilgilendirme Merkezi
                </h2>
                <span className="hidden sm:inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                  Sanal POS & Banka Uyumlu
                </span>
              </div>
              <p className="text-[11px] sm:text-xs text-slate-400">
                6502 Sayılı Tüketicinin Korunması Kanunu, Mesafeli Sözleşmeler Yönetmeliği & 6698 Sayılı KVKK Uyarınca
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrint}
              className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors text-xs hidden sm:flex items-center gap-1.5"
              title="Sözleşmeyi Yazdır"
            >
              <Printer className="w-4 h-4" />
              <span>Yazdır</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tab Buttons (5 Comprehensive Tabs) */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 p-1.5 bg-slate-950 rounded-2xl border border-slate-800 shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('preInfo')}
            className={`py-2 px-2 rounded-xl text-[11px] sm:text-xs font-bold transition-all flex items-center justify-center gap-1 text-center ${
              activeTab === 'preInfo'
                ? 'bg-emerald-600 text-white shadow-md'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <FileText className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">Ön Bilgilendirme</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('distanceSale')}
            className={`py-2 px-2 rounded-xl text-[11px] sm:text-xs font-bold transition-all flex items-center justify-center gap-1 text-center ${
              activeTab === 'distanceSale'
                ? 'bg-emerald-600 text-white shadow-md'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <Scale className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">Mesafeli Satış</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('cancellationRefund')}
            className={`py-2 px-2 rounded-xl text-[11px] sm:text-xs font-bold transition-all flex items-center justify-center gap-1 text-center ${
              activeTab === 'cancellationRefund'
                ? 'bg-rose-600 text-white shadow-md'
                : 'text-rose-400 hover:text-rose-200 hover:bg-slate-900'
            }`}
          >
            <Ban className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate font-black">İptal & Cayma İstisnası</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('terms')}
            className={`py-2 px-2 rounded-xl text-[11px] sm:text-xs font-bold transition-all flex items-center justify-center gap-1 text-center ${
              activeTab === 'terms'
                ? 'bg-emerald-600 text-white shadow-md'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">Kullanıcı & Lisans</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('kvkk')}
            className={`col-span-2 sm:col-span-1 py-2 px-2 rounded-xl text-[11px] sm:text-xs font-bold transition-all flex items-center justify-center gap-1 text-center ${
              activeTab === 'kvkk'
                ? 'bg-emerald-600 text-white shadow-md'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            <Lock className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">KVKK & Gizlilik</span>
          </button>
        </div>

        {/* Scrollable Legal Content */}
        <div className="flex-1 overflow-y-auto pr-1 space-y-4 text-xs sm:text-sm text-slate-300 leading-relaxed font-sans">
          
          {/* TAB 1: ÖN BİLGİLENDİRME KOŞULLARI */}
          {activeTab === 'preInfo' && (
            <div className="space-y-4 p-4 sm:p-5 rounded-2xl bg-slate-950/80 border border-slate-800">
              <div className="p-3.5 rounded-xl bg-emerald-950/40 border border-emerald-500/30 text-emerald-300 font-semibold text-xs flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Ön Bilgilendirme Formu - Dijital Yazılım Lisans & Seans Havuzu Hizmetleri</span>
              </div>

              <div className="space-y-3.5">
                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1.5 flex items-center gap-2">
                  <Building2 className="w-4 h-4 text-emerald-400" />
                  <span>1. SATICI / HİZMET SAĞLAYICI VE ŞİRKET BİLGİLERİ</span>
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs bg-slate-900/60 p-3 rounded-xl border border-slate-800/80">
                  <div className="sm:col-span-2"><strong>Ticari Unvan:</strong> {COMPANY_IDENTITY.legalName}</div>
                  <div><strong>Marka:</strong> {COMPANY_IDENTITY.brandName}</div>
                  <div><strong>Yetkili:</strong> {COMPANY_IDENTITY.authorizedPerson}</div>
                  <div><strong>Vergi Dairesi / Vergi No:</strong> {COMPANY_IDENTITY.taxOffice} — {COMPANY_IDENTITY.taxNumber}</div>
                  <div><strong>Ticaret Sicil No:</strong> {COMPANY_IDENTITY.tradeRegistryNo}</div>
                  <div><strong>MERSİS No:</strong> {COMPANY_IDENTITY.mersisNo}</div>
                  <div><strong>Telefon / WhatsApp:</strong> {COMPANY_IDENTITY.internationalPhone}</div>
                  <div><strong>E-Posta:</strong> {COMPANY_IDENTITY.contactEmail}</div>
                  <div className="sm:col-span-2"><strong>Açık Adres:</strong> {COMPANY_IDENTITY.address}</div>
                  <div className="sm:col-span-2"><strong>Web:</strong> <a href={COMPANY_IDENTITY.website} target="_blank" rel="noreferrer">{COMPANY_IDENTITY.website}</a></div>
                </div>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1.5 pt-2">
                  2. HİZMETİN TEMEL NİTELİKLERİ VE İFA KAPSAMI
                </h4>
                <p>
                  AuraBio Frekans Sistemi; web tabanlı optik kamera spektral tarama analizörü, 7 Çakra & 5 Kalbi Letaif rezonans ölçüm modülleri, 99 Esmaü’l Hüsna & Şifa Ayetleri Solfeggio ses osiloskop frekans aktarım motoru, grup aura senkronizasyonu ve otomatik danışan PDF teknik raporlama araçlarını içeren <strong>dijital gayrimaddi yazılım lisansı ve seans kredi havuzu</strong> hizmetidir.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1.5 pt-2">
                  3. ÖDEME YÖNTEMLERİ, FİYATLANDIRMA VE VERGİLENDİRME
                </h4>
                <p>
                  Paket bedeli, para birimi, vergiler ve kullanılabilir ödeme yöntemi sipariş özeti ile ödeme adımında gösterilir. Ödeme, yalnızca ödeme adımında açıkça sunulan yöntem üzerinden yapılmalıdır.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1.5 pt-2">
                  4. DİJİTAL İFA VE ANINDA ERİŞİM SAĞLANMASI
                </h4>
                <p>
                  Ödeme onayı sisteme ulaştığı anda, alıcının kullanıcı hesabı otomatik veya bayi yetkilendirmesi ile derhal aktif edilir; yazılım modüllerine, seans havuzuna ve frekans kütüphanesine anında kesintisiz erişim sağlanır. Fiziksel kargo teslimatı bulunmamaktadır.
                </p>

                <div className="p-3.5 rounded-xl bg-rose-950/50 border-2 border-rose-500/50 text-rose-200 text-xs space-y-1.5">
                  <div className="font-black text-rose-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                    <span>CAYMA HAKKI BİLGİLENDİRMESİ:</span>
                  </div>
                  <p>
                    Cayma hakkı ve olası istisnalar işlemin niteliğine, ifa durumuna ve yürürlükteki mevzuata göre değerlendirilir. Bu metin kanuni hakları ortadan kaldırmaz; somut işlem için hukuk danışmanlığı alınmalıdır.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: MESAFELİ SATIŞ SÖZLEŞMESİ */}
          {activeTab === 'distanceSale' && (
            <div className="space-y-4 p-4 sm:p-5 rounded-2xl bg-slate-950/80 border border-slate-800">
              <div className="p-3.5 rounded-xl bg-indigo-950/40 border border-indigo-500/30 text-indigo-300 font-semibold text-xs flex items-center gap-2">
                <Scale className="w-4 h-4 text-indigo-400 shrink-0" />
                <span>Mesafeli / İş Yeri Dışı Satış ve Doğrudan Satıcı Sözleşmesi</span>
              </div>

              <div className="space-y-3.5">
                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1">
                  MADDE 1 - TARAFLAR
                </h4>
                <div className="text-xs space-y-1 bg-slate-900/60 p-3 rounded-xl border border-slate-800/80">
                  <p><strong>SATICI / HİZMET SAĞLAYICI:</strong> {COMPANY_IDENTITY.legalName}</p>
                  <p><strong>MARKA / YETKİLİ:</strong> {COMPANY_IDENTITY.brandName} — {COMPANY_IDENTITY.authorizedPerson}</p>
                  <p><strong>VERGİ DAİRESİ / VERGİ NO:</strong> {COMPANY_IDENTITY.taxOffice} — {COMPANY_IDENTITY.taxNumber}</p>
                  <p><strong>TİCARET SİCİL NO / MERSİS NO:</strong> {COMPANY_IDENTITY.tradeRegistryNo} / {COMPANY_IDENTITY.mersisNo}</p>
                  <p><strong>ADRES:</strong> {COMPANY_IDENTITY.address}</p>
                  <p><strong>İLETİŞİM:</strong> {COMPANY_IDENTITY.internationalPhone} — {COMPANY_IDENTITY.contactEmail} — {COMPANY_IDENTITY.website}</p>
                  <p><strong>ALICI (MÜŞTERİ / BAYİ / DOĞRUDAN SATICI):</strong> AuraBio Frekans platformu ({COMPANY_IDENTITY.website}) üzerinden kayıt formunu dolduran, paketi seçen ve ödeme/onay süreçlerini tamamlayan gerçek veya tüzel kişidir. Fatura, hak ediş ve hukuki işlemlerde ALICI'nın kayıt sırasında beyan ettiği gerçek kimlik, T.C. Kimlik/Vergi numarası ve iletişim bilgileri esas alınır; arayüzde yer alabilecek takma ad (nickname) yalnızca görünüm amaçlıdır.</p>
                </div>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  MADDE 2 - SÖZLEŞMENİN KONUSU VE HUKUKİ DAYANAĞI
                </h4>
                <p>
                  2.1. İşbu sözleşmenin konusu; ALICI'nın SATICI'ya ait {COMPANY_IDENTITY.website} dijital platformu üzerinden veya mesafeli / iş yeri dışı / doğrudan satış kanalları aracılığıyla siparişini verdiği dijital yazılım kullanım lisansı, seans kredi havuzu paketleri ve ilgili hizmetlerin satışı, ifası, iptal/cayma koşulları ile bayi/doğrudan satıcı statüsüne ilişkin hak ve yükümlülüklerin 6502 sayılı Tüketicinin Korunması Hakkında Kanun, Mesafeli Sözleşmeler Yönetmeliği, İş Yeri Dışında Kurulan Sözleşmeler Yönetmeliği ve ilgili mevzuat çerçevesinde düzenlenmesidir.
                </p>
                <p>
                  2.2. SATICI kayıtları ve bayi yetkilendirmeleri yönetici onayı ve ödeme doğrulamasına tabidir; onayı tamamlanmamış hesaplarda yetki veya kredi aktif hale getirilmez.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  MADDE 3 - HİZMETİN TEMEL NİTELİKLERİ, İFA VE TESLİMAT ŞARTLARI
                </h4>
                <p>
                  3.1. Hizmet Kapsamı: AuraBio Frekans Sistemi; web tabanlı optik kamera spektral tarama analizörü, 7 Çakra &amp; 5 Kalbi Letaif rezonans ölçüm modülleri, 99 Esmaü'l Hüsna &amp; Şifa Ayetleri Solfeggio ses osiloskop frekans aktarım motoru, grup aura senkronizasyonu ve otomatik danışan PDF teknik raporlama araçlarını içeren dijital gayrimaddi yazılım lisansı ve seans kredi havuzu hizmetidir.
                </p>
                <p>
                  3.2. Dijital İfa ve Anında Erişim: Sözleşme konusu hizmet gayrimaddi dijital yazılım lisansı ve seans kredi paketlerinden oluşur; fiziksel kargo teslimatı bulunmamaktadır. Ödeme onayı sisteme ulaştığı anda ALICI'nın kullanıcı hesabı otomatik veya bayi/yönetici yetkilendirmesi ile aktif edilir; yazılım modüllerine, seans havuzuna ve frekans kütüphanesine erişim sağlanır. ALICI'nın sisteme giriş yapması veya kredi/modül kullanımının başlaması ile ifa ve teslimat koşulları işleyiş kaydı kapsamında değerlendirilir.
                </p>
                <p>
                  3.3. Seans Kredilerinin Süresiz Kullanım Güvencesi ve Teknik Destek: Satın alınan paketlerdeki seans kredileri, hesap kuralları ve platform işleyişi çerçevesinde kullanıcı hesabında süresiz kullanım güvencesiyle saklanır (yanma/silinme kuralı ilgili paket/sistem koşullarına göre işletilir). Sistemden kaynaklanan teknik erişim engeli veya seans yükleme hatasında ALICI, {COMPANY_IDENTITY.internationalPhone} numaralı resmi WhatsApp destek hattına bildirimde bulunarak teknik destek, bakiye düzeltmesi veya telafi kredisi talep edebilir. Teknik aksaklıklar öncelikle giderilir; cayma ve iade talepleri yürürlükteki mevzuata göre incelenir.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  MADDE 4 - FİYATLANDIRMA, ÖDEME YÖNTEMLERİ, VERGİLENDİRME VE ÖDEME GÜVENLİĞİ
                </h4>
                <p>
                  4.1. Fiyatlandırma ve Ödeme: Paket bedeli, para birimi, vergiler ve geçerli ödeme yöntemi sipariş özeti ve ödeme adımında açıkça gösterilir. Ödeme, yalnızca ödeme adımında sunulan yöntem (örneğin 3D Secure Sanal POS üzerinden kredi/banka kartı veya resmi ödeme adımları) üzerinden yapılır.
                </p>
                <p>
                  4.2. Vergilendirme ve Mali Kayıtlar: Satış ve hak ediş/komisyon süreçlerinde yürürlükteki vergi mevzuatı (e-Fatura/e-Arşiv fatura düzeni, stopaj ve banka transferi kuralları) uygulanır.
                </p>
                <p>
                  4.3. Kart Güvenliği ve Ters İbraz (Chargeback): Ödeme güvenliği ve itiraz süreçleri, işlemde kullanılan ödeme sağlayıcısının koşulları ve yürürlükteki mevzuat çerçevesinde değerlendirilir. ALICI ve SATICI'nın kanuni başvuru ve itiraz hakları saklıdır.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  MADDE 5 - CAYMA HAKKI, İPTAL VE İADE KOŞULLARI
                </h4>
                <p>
                  5.1. ALICI'nın cayma hakkı ve olası istisnalar, işlemin niteliğine, dijital ifa durumuna ve 6502 sayılı Kanun ile ilgili yönetmelik hükümlerine göre değerlendirilir. Bu sözleşme ALICI'nın kanuni haklarını ortadan kaldırmaz.
                </p>
                <p>
                  5.2. İptal, iade veya cayma bildirimleri {COMPANY_IDENTITY.contactEmail} e-posta adresi veya {COMPANY_IDENTITY.internationalPhone} numaralı destek hattı üzerinden iletilir; mevzuat ve somut işlem koşullarına göre incelenerek sonuçlandırılır.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  MADDE 6 - DOĞRUDAN SATIŞ (MONOLINE / UNILEVEL) VE BAYİ KURALLARI
                </h4>
                <p>
                  6.1. ALICI'nın açık onayı ile doğrudan satıcı / bayi statüsüne geçmesi halinde, kazanç ve komisyon hak edişleri yalnızca gerçek ürün/hizmet/paket satış hacmine ve onaylı sistem kurallarına dayanır; tek başına yeni üye kaydına prim ödenmez.
                </p>
                <p>
                  6.2. Bayi/kullanıcı, şifresini ve hesap erişim bilgilerini gizli tutmakla yükümlüdür. Aynı anda yetkisiz biçimde birden fazla farklı lokasyon veya cihazda şüpheli aktivitelerle hesap paylaşımı tespit edilmesi halinde SATICI hesabı askıya alma hakkına sahiptir.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  MADDE 7 - FİKRİ MÜLKİYET (5846 SAYILI FSEK) VE TIBBİ SORUMLULUK REDDİ
                </h4>
                <p>
                  7.1. Fikri ve Sınai Mülkiyet (5846 sayılı FSEK): AuraBio Frekans markası, arayüzü, yazılım kodları, ses/frekans modülleri ve raporlama altyapısı üzerindeki haklar 5846 sayılı Kanun ve ilgili mevzuat çerçevesinde korunur. ALICI veya bayi; yazılımı kaynak koduna ayıramaz (decompile), tersine mühendisliğe (reverse engineering) tabi tutamaz, kopyalayamaz veya yetkisiz üçüncü kişilere kiralayamaz/satamaz. İhlallerde yasal başvuru hakları ile sözleşmede öngörülen cezai şart/tazminat hükümleri saklıdır.
                </p>
                <p>
                  7.2. Tıbbi Teşhis ve Tedavi İkamesi Olmadığına Dair Beyan: AuraBio Frekans sistemi tıbbi bir teşhis, tanı, reçete veya tedavi cihazı/yazılımı değildir; yalnızca bireysel farkındalık, biyo-rezonans, frekans analizi ve holistik wellness/danışmanlık amaçlıdır. Tıbbi rahatsızlıklarda uzman bir hekime başvurulması gerekir; sistemdeki yorum ve çıktılar tıbbi tavsiye yerine geçmez.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  MADDE 8 - 6698 SAYILI KVKK, KAMERA VERİLERİ VE UYUŞMAZLIKLAR
                </h4>
                <p>
                  8.1. Veri Sorumlusu ve Başvuru: 6698 sayılı KVKK kapsamında veri sorumlusu {COMPANY_IDENTITY.legalName} (Adres: {COMPANY_IDENTITY.address} | Tel: {COMPANY_IDENTITY.internationalPhone} | E-Posta: {COMPANY_IDENTITY.contactEmail}) olup, KVKK Madde 11 kapsamındaki haklar için başvurular bu kanallardan yapılabilir.
                </p>
                <p>
                  8.2. Kamera Optik Ölçüm Verileri ve Kart Bilgileri: Kamera optik spektral analizinde kullanılan anlık görüntü kareleri, yalnızca kullanıcının tarayıcısında (client-side) piksellerin frekans dalga boyuna dönüştürülmesi için işlenir; kamera video kayıtları veya fotoğrafları sunuculara depolanmaz ve üçüncü kişilerle paylaşılmaz. Ödeme sırasında kart verilerinin işlenme şekli ilgili ödeme sağlayıcısının altyapısına ve ödeme adımındaki bilgilendirmeye tabidir.
                </p>
                <p>
                  8.3. Yetkili Merciler ve Yürürlük: Uyuşmazlıklarda mevzuattaki parasal sınırlara göre Tüketici Hakem Heyetleri ve Tüketici Mahkemeleri (veya ticari nitelikteki uyuşmazlıklarda yetkili Mahkemeler ve İcra Daireleri) yetkilidir. Elektronik veya fiziki onay ile yürürlüğe girer.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  ONAY ALANI
                </h4>
                <div className="text-xs space-y-1 bg-slate-900/60 p-3 rounded-xl border border-slate-800/80">
                  <p><strong>SATICI:</strong> {COMPANY_IDENTITY.legalName} — Yetkili: {COMPANY_IDENTITY.authorizedPerson} ({COMPANY_IDENTITY.address} — {COMPANY_IDENTITY.taxOffice}: {COMPANY_IDENTITY.taxNumber})</p>
                  <p><strong>ALICI:</strong> [Ad Soyad / Ünvan — T.C. Kimlik / Vergi No — Onay Tarihi ve Saati]</p>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: İPTAL, İADE VE CAYMA HAKKI İSTİSNASI (DİJİTAL ÜRÜN KORUMASI) */}
          {activeTab === 'cancellationRefund' && (
            <div className="space-y-4 p-4 sm:p-5 rounded-2xl bg-slate-950/80 border-2 border-rose-500/40">
              <div className="p-3.5 rounded-xl bg-rose-950/60 border border-rose-500/50 text-rose-200 font-bold text-xs flex items-center gap-2">
                <Ban className="w-5 h-5 text-rose-400 shrink-0" />
                <span>İptal, İade ve Cayma Hakkı Şartları</span>
              </div>

              <div className="space-y-3.5 text-slate-200">
                <div className="p-4 rounded-2xl bg-rose-950/30 border border-rose-500/40 space-y-2">
                  <h4 className="font-black text-rose-300 text-sm flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                    <span>İPTAL, İADE VE CAYMA KOŞULLARI</span>
                  </h4>
                  <p className="text-xs leading-relaxed text-slate-200">
                    Cayma, iptal ve iade koşulları işlemin niteliğine ve yürürlükteki tüketici mevzuatına göre değerlendirilir. Aşağıdaki metin hukuki danışman incelemesi gerektiren bilgilendirmedir:
                  </p>
                  <blockquote className="p-3 rounded-xl bg-slate-900 border-l-4 border-rose-500 text-xs italic font-medium text-amber-200">
                    "Cayma hakkına uygulanacak istisnalar, yürürlükteki mevzuat ve somut işlem koşullarına göre belirlenir."
                  </blockquote>
                </div>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  1. DİJİTAL LİSANS VE SEANS KREDİLERİNİN NİTELİĞİ
                </h4>
                <p>
                  AuraBio Frekans sistemi üzerinden sunulan dijital hizmet ve seans kredilerinin teslim/başlangıç zamanı sipariş kaydında gösterilir. Cayma, iptal ve iade koşulları yürürlükteki mevzuat ve somut sipariş durumuna göre uygulanır.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  2. İPTAL VE İADE TALEPLERİ
                </h4>
                <p>
                  İptal veya iade talepleri destek kanallarından iletilir ve mevzuata uygun olarak değerlendirilir. Kullanıcıların kanuni hakları bu bilgilendirme ile sınırlandırılmaz.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  3. SEANS KREDİLERİNİN SÜRESİZ KULLANIM GÜVENCESİ
                </h4>
                <p>
                  İade yapılmamasına karşılık, satın alınan paketlerdeki seans kredileri <strong>hiçbir zaman yanmaz veya silinmez</strong>. Kullanıcı dilediği zaman aralığında kredilerini tüketebilir.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  4. HATA VE TEKNİK DESTEK SÜRECİ
                </h4>
                <p>
                  Sistemden kaynaklanan herhangi bir teknik erişim engeli veya seans yükleme hatası durumunda ALICI, {ADMIN_PHONE} numaralı resmi WhatsApp destek hattına bildirimde bulunarak teknik yardım, seans bakiye düzeltmesi veya telafi kredisi talep edebilir. Teknik aksaklıklar öncelikle giderilir; cayma ve iade talepleri yürürlükteki mevzuata göre incelenir.
                </p>
              </div>
            </div>
          )}

          {/* TAB 4: KULLANICI & LİSANS & FİKRİ MÜLKİYET KOŞULLARI */}
          {activeTab === 'terms' && (
            <div className="space-y-4 p-4 sm:p-5 rounded-2xl bg-slate-950/80 border border-slate-800">
              <div className="p-3.5 rounded-xl bg-teal-950/40 border border-teal-500/30 text-teal-300 font-semibold text-xs flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-teal-400 shrink-0" />
                <span>Kullanıcı, Yazılım Lisans & Fikri Mülkiyet Sözleşmesi (Terms of Service)</span>
              </div>

              <div className="space-y-3.5">
                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1">
                  1. FİKRİ VE SINAİ MÜLKİYET HAKLARI KORUMASI (5846 SAYILI FSEK)
                </h4>
                <p>
                  AuraBio Frekans markası ve içerikleri üzerindeki haklar, ilgili kayıtlar ve yürürlükteki mevzuat çerçevesinde değerlendirilir. Sistem işletmecisinin bilgileri: {COMPANY_IDENTITY.legalName}; yetkili: {COMPANY_IDENTITY.authorizedPerson}.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  2. TERSİNE MÜHENDİSLİK, KOPYALAMA VE KORSAN YASAĞI
                </h4>
                <p>
                  Kullanıcı veya Bayi; yazılımı kaynak kodlarına ayrıştıramaz (decompile), tersine mühendisliğe (reverse engineering) tabi tutamaz, benzerini üretmek amacıyla kopyalayamaz veya yetkisiz 3. şahıslara kiralayamaz/satamaz. Tespit edilen ihlallerde 300.000 USD'den başlayan cezai şart ve suç duyurusu hakkı saklıdır.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  3. TIBBİ TEŞHİS VE TEDAVİ İKAMESİ OLMADIĞINA DAİR TAAHHÜT (MEDICAL DISCLAIMER)
                </h4>
                <div className="p-3.5 rounded-xl bg-amber-950/40 border border-amber-500/40 text-amber-200 text-xs space-y-1">
                  <p className="font-bold text-amber-300">
                    ⚠️ Yasal Sağlık ve Sorumluluk Reddi Beyanı:
                  </p>
                  <p>
                    AuraBio Frekans sistemi tıbbi bir teşhis, tanı, reçete veya tedavi cihazı/yazılımı değildir. Yalnızca bireysel farkındalık, biyo-rezonans, frekans analizi ve holistik danışmanlık amaçlı geliştirilmiştir. Tıbbi rahatsızlıklarda uzman bir hekime başvurulması zorunludur. Sistemin kullanımından doğabilecek tıbbi yorumlardan SATICI sorumlu tutulamaz.
                  </p>
                </div>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  4. HESAP GÜVENLİĞİ VE KÖTÜYE KULLANIM
                </h4>
                <p>
                  Kullanıcı hesabının şifresini gizli tutmakla yükümlüdür. Bir hesabın aynı anda yetkisiz biçimde birden fazla farklı lokasyon veya cihazda şüpheli aktivitelerle paylaşılması durumunda SATICI hesabı askıya alma hakkına sahiptir.
                </p>
              </div>
            </div>
          )}

          {/* TAB 5: KVKK & GİZLİLİK POLİTİKASI */}
          {activeTab === 'kvkk' && (
            <div className="space-y-4 p-4 sm:p-5 rounded-2xl bg-slate-950/80 border border-slate-800">
              <div className="p-3.5 rounded-xl bg-cyan-950/40 border border-cyan-500/30 text-cyan-300 font-semibold text-xs flex items-center gap-2">
                <Lock className="w-4 h-4 text-cyan-400 shrink-0" />
                <span>6698 Sayılı KVKK Aydınlatma Metni & Gizlilik Politikası (Privacy Policy)</span>
              </div>

              <div className="space-y-3.5">
                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1">
                  1. VERİ SORUMLUSU VE KAPSAM
                </h4>
                <p>
                  6698 sayılı Kişisel Verilerin Korunması Kanunu kapsamında veri sorumlusu bilgileri: {COMPANY_IDENTITY.legalName}, {COMPANY_IDENTITY.address}, {COMPANY_IDENTITY.phone}, {COMPANY_IDENTITY.contactEmail}. Kişisel veriler hizmetin sunulması ve mevzuattan doğan yükümlülükler kapsamında işlenir.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  2. KREDİ KARTI BİLGİLERİNİN SAKLANMAMASI GÜVENCESİ
                </h4>
                <p>
                  Ödeme sırasında kart verilerinin işlenme biçimi, kullanılan ödeme sağlayıcısının altyapısına bağlıdır. Sağlayıcı ve veri işleme bilgileri ödeme adımında ayrıca açıklanmalı; bu metin tek başına kart verilerinin saklanmadığını doğrulamaz.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  3. KAMERA VE OPTİK ÖLÇÜM VERİLERİ GÜVENLİĞİ
                </h4>
                <p>
                  Kamera optik spektral analizinde kullanılan anlık görüntü kareleri yalnızca kullanıcının tarayıcısında (client-side) piksellerin frekans dalga boyuna dönüştürülmesi için işlenir; kamera video kayıtları veya fotoğrafları sunuculara depolanmaz ve 3. şahıslarla paylaşılmaz.
                </p>

                <h4 className="font-bold text-slate-100 text-sm border-b border-slate-800 pb-1 pt-2">
                  4. VERİ SAHİBİNİN HAKLARI (KVKK MADDE 11)
                </h4>
                <p>
                  Kullanıcılar; verilerinin işlenip işlenmediğini öğrenme, yanlış işlenmişse düzeltilmesini talep etme ve kanuni şartlar çerçevesinde silinmesini isteme haklarına sahiptir. Talepler {ADMIN_EMAILS[0]} adresine iletilebilir.
                </p>
              </div>
            </div>
          )}

        </div>

        {/* Modal Footer */}
        <div className="pt-3 border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3 shrink-0">
          <div className="text-[11px] text-slate-400 text-center sm:text-left">
            {COMPANY_IDENTITY.brandName} © {new Date().getFullYear()} • {COMPANY_IDENTITY.legalName}
          </div>
          
          <button
            type="button"
            onClick={onClose}
            className="w-full sm:w-auto px-7 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-lg shadow-emerald-950/60 transition-all cursor-pointer"
          >
            Okudum, Anladım & Kabul Ediyorum
          </button>
        </div>

      </div>
    </div>
  );
};
