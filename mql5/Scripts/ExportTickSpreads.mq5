//+------------------------------------------------------------------+
//| ExportTickSpreads.mq5                                            |
//| Read-only tick-spread exporter. No OrderSend.                   |
//| Samples real tick bid/ask spreads one day at a time via         |
//| CopyTicksRange(COPY_TICKS_INFO) and aggregates into             |
//| (symbol, ISO weekday 1..7, UTC hour 0..23) buckets.             |
//| time_server is converted to UTC with the ET+7 per-date US DST   |
//| rule (same rule as MT-1 calendar: server = America/New_York+7h).|
//+------------------------------------------------------------------+
#property copyright "mt5-arch-integration"
#property version   "1.00"
#property script_show_inputs

#include <FxSymbolRegistry.mqh>

input string InpBroker = "";
input string InpSymbols = "AUDUSD,EURGBP,EURJPY,EURUSD,GBPJPY,GBPUSD,NZDJPY,NZDUSD,USDCAD,USDCHF,USDJPY,XAUUSD";
input int    InpDays = 60;
input string InpOutDir = "mt5_arch\\costs";
input string InpChallengeFile = "mt5_arch\\costs\\export_ticks_challenge.json";

#define SPREAD_BIN_SCALE 10.0
#define SPREAD_MAX_BINS 4096

class SpreadBucket
  {
public:
   long   count;
   double sum_spread;
   double sum_bid;
   long   bins[];

   SpreadBucket()
     {
      count = 0;
      sum_spread = 0.0;
      sum_bid = 0.0;
      ArrayResize(bins, SPREAD_MAX_BINS);
      ArrayInitialize(bins, 0);
     }

   void Add(const double spread, const double bid)
     {
      int key = (int)MathRound(spread * SPREAD_BIN_SCALE);
      if(key < 0)
         key = 0;
      if(key >= SPREAD_MAX_BINS)
         key = SPREAD_MAX_BINS - 1;
      bins[key]++;
      count++;
      sum_spread += spread;
      sum_bid += bid;
     }

   double ValueAtRank(const long rank)
     {
      long cum = 0;
      for(int i = 0; i < SPREAD_MAX_BINS; i++)
        {
         if(bins[i] <= 0)
            continue;
         cum += bins[i];
         if(cum > rank)
            return (double)i / SPREAD_BIN_SCALE;
        }
      return 0.0;
     }

   double Median()
     {
      if(count <= 0)
         return 0.0;
      if(count % 2 == 1)
         return ValueAtRank(count / 2);
      return (ValueAtRank(count / 2 - 1) + ValueAtRank(count / 2)) / 2.0;
     }

   double P90()
     {
      if(count <= 0)
         return 0.0;
      long rank = (long)MathCeil(0.9 * (double)count) - 1;
      if(rank < 0)
         rank = 0;
      if(rank >= count)
         rank = count - 1;
      return ValueAtRank(rank);
     }
  };

string g_csv_name = "";
string g_csv_sha = "";
string g_hist_name = "";
string g_hist_sha = "";
long   g_total_rows = 0;
long   g_hist_rows = 0;
string g_ok_symbols[];
string g_skip_symbols[];
string g_symbols_requested[];
double g_commission_per_lot = -1.0;
long   g_commission_samples = 0;
string g_commission_source = "null";
string g_commission_basis = "unknown";
long   g_commission_multiplier = 0;
string g_daily_symbol[];
string g_daily_date[];
string g_daily_status[];

string g_cov_symbol[];
long   g_cov_requested_days[];
long   g_cov_days_with_ticks[];
long   g_cov_weekend_closed[];
long   g_cov_weekday_zero[];
long   g_cov_failed_days[];
long   g_cov_invalid_quotes[];
long   g_cov_ticks[];
bool   g_cov_eligible[];
long   g_total_copy_errors = 0;
long   g_total_failed_days = 0;
long   g_total_weekday_zero = 0;
long   g_total_weekend_closed = 0;
long   g_total_invalid_quotes = 0;

//+------------------------------------------------------------------+
string JEsc(const string s)
  {
   string o = s;
   StringReplace(o, "\\", "\\\\");
   StringReplace(o, "\"", "\\\"");
   StringReplace(o, "\r", "\\r");
   StringReplace(o, "\n", "\\n");
   return o;
  }

string Pad2(const int v)
  {
   return (v < 10 ? "0" : "") + IntegerToString(v);
  }

string DateTag(const datetime t)
  {
   MqlDateTime dt;
   TimeToStruct(t, dt);
   return IntegerToString(dt.year) + Pad2(dt.mon) + Pad2(dt.day);
  }

datetime StartOfDay(const datetime t)
  {
   MqlDateTime dt;
   TimeToStruct(t, dt);
   dt.hour = 0;
   dt.min = 0;
   dt.sec = 0;
   return StructToTime(dt);
  }

int DayOfWeekOf(const datetime t)
  {
   MqlDateTime dt;
   TimeToStruct(t, dt);
   return dt.day_of_week;  // 0 = Sunday
  }

datetime NthSunday(const int year, const int month, const int nth)
  {
   datetime first = StringToTime(IntegerToString(year) + "." + Pad2(month) + ".01 00:00:00");
   int dow = DayOfWeekOf(first);
   int first_sunday = 1 + ((7 - dow) % 7);
   int day = first_sunday + 7 * (nth - 1);
   return StringToTime(IntegerToString(year) + "." + Pad2(month) + "." + Pad2(day) + " 00:00:00");
  }

bool IsUsDstLocal(const datetime local_et)
  {
   MqlDateTime dt;
   TimeToStruct(local_et, dt);
   datetime start = NthSunday(dt.year, 3, 2) + 2 * 3600;
   datetime end = NthSunday(dt.year, 11, 1) + 2 * 3600;
   return (local_et >= start && local_et < end);
  }

//| server wall = America/New_York + 7h. UTC = server - 2h (EST) or - 3h (EDT).
datetime ServerToUtc(const datetime server_time)
  {
   datetime local_et = server_time - 7 * 3600;
   if(IsUsDstLocal(local_et))
      return server_time - 3 * 3600;
   return server_time - 2 * 3600;
  }

double MedianSorted(const double &vals[], const int n)
  {
   if(n <= 0)
      return 0.0;
   if(n % 2 == 1)
      return vals[n / 2];
   return (vals[n / 2 - 1] + vals[n / 2]) / 2.0;
  }

double PercentileSorted(const double &vals[], const int n, const double p)
  {
   if(n <= 0)
      return 0.0;
   int idx = (int)MathCeil(p * n) - 1;
   if(idx < 0)
      idx = 0;
   if(idx >= n)
      idx = n - 1;
   return vals[idx];
  }

string StringArrayJson(const string &items[])
  {
   string out = "[";
   int n = ArraySize(items);
   for(int i = 0; i < n; i++)
     {
      if(i > 0)
         out += ",";
      out += "\"" + JEsc(items[i]) + "\"";
     }
   return out + "]";
  }

string ReadTextFileRaw(const string path)
  {
   int h = FileOpen(path, FILE_READ | FILE_TXT | FILE_ANSI | FILE_SHARE_READ);
   if(h == INVALID_HANDLE)
     {
      Print("ReadTextFileRaw FileOpen fail err=", GetLastError(), " path=", path);
      return "";
     }
   string raw = "";
   while(!FileIsEnding(h))
      raw += FileReadString(h);
   FileClose(h);
   return raw;
  }

string ExtractJsonString(const string body, const string key)
  {
   int p = StringFind(body, "\"" + key + "\"");
   if(p < 0)
      return "";
   int colon = StringFind(body, ":", p);
   if(colon < 0)
      return "";
   int q1 = StringFind(body, "\"", colon + 1);
   if(q1 < 0)
      return "";
   int q2 = StringFind(body, "\"", q1 + 1);
   if(q2 < 0)
      return "";
   return StringSubstr(body, q1 + 1, q2 - q1 - 1);
  }

string Sha256File(const string path)
  {
   int h = FileOpen(path, FILE_READ | FILE_BIN);
   if(h == INVALID_HANDLE)
      return "";
   int size = (int)FileSize(h);
   uchar data[];
   ArrayResize(data, size);
   if(size > 0)
      FileReadArray(h, data, 0, size);
   FileClose(h);
   uchar key[];
   uchar digest[];
   int n = (int)CryptEncode(CRYPT_HASH_SHA256, data, key, digest);
   if(n <= 0)
     {
      Print("CryptEncode SHA256 failed err=", GetLastError());
      return "";
     }
   string hex = "";
   for(int i = 0; i < n; i++)
      hex += StringFormat("%02x", digest[i]);
   return hex;
  }

void AddString(string &arr[], const string value)
  {
   int n = ArraySize(arr);
   ArrayResize(arr, n + 1);
   arr[n] = value;
  }

void AddCoverage(const string symbol, const long requested_days, const long days_with_ticks,
                 const long weekend_closed, const long weekday_zero, const long failed_days,
                 const long invalid_quotes, const long ticks, const bool eligible)
  {
   int n = ArraySize(g_cov_symbol);
   ArrayResize(g_cov_symbol, n + 1);
   ArrayResize(g_cov_requested_days, n + 1);
   ArrayResize(g_cov_days_with_ticks, n + 1);
   ArrayResize(g_cov_weekend_closed, n + 1);
   ArrayResize(g_cov_weekday_zero, n + 1);
   ArrayResize(g_cov_failed_days, n + 1);
   ArrayResize(g_cov_invalid_quotes, n + 1);
   ArrayResize(g_cov_ticks, n + 1);
   ArrayResize(g_cov_eligible, n + 1);
   g_cov_symbol[n] = symbol;
   g_cov_requested_days[n] = requested_days;
   g_cov_days_with_ticks[n] = days_with_ticks;
   g_cov_weekend_closed[n] = weekend_closed;
   g_cov_weekday_zero[n] = weekday_zero;
   g_cov_failed_days[n] = failed_days;
   g_cov_invalid_quotes[n] = invalid_quotes;
   g_cov_ticks[n] = ticks;
   g_cov_eligible[n] = eligible;
  }

string CoverageJson()
  {
   string out = "[";
   int n = ArraySize(g_cov_symbol);
   for(int i = 0; i < n; i++)
     {
      if(i > 0)
         out += ",";
      out += "{\"symbol\":\"" + JEsc(g_cov_symbol[i]) + "\"";
      out += ",\"requested_days\":" + IntegerToString(g_cov_requested_days[i]);
      out += ",\"days_with_ticks\":" + IntegerToString(g_cov_days_with_ticks[i]);
      out += ",\"weekend_closed_days\":" + IntegerToString(g_cov_weekend_closed[i]);
      out += ",\"weekday_zero_days\":" + IntegerToString(g_cov_weekday_zero[i]);
      out += ",\"failed_days\":" + IntegerToString(g_cov_failed_days[i]);
      out += ",\"invalid_quotes\":" + IntegerToString(g_cov_invalid_quotes[i]);
      out += ",\"ticks\":" + IntegerToString(g_cov_ticks[i]);
      out += ",\"eligible\":" + (g_cov_eligible[i] ? "true" : "false") + "}";
     }
   return out + "]";
  }

void AddDaily(const string symbol, const datetime day, const string status)
  {
   int n = ArraySize(g_daily_symbol);
   ArrayResize(g_daily_symbol, n + 1);
   ArrayResize(g_daily_date, n + 1);
   ArrayResize(g_daily_status, n + 1);
   g_daily_symbol[n] = symbol;
   g_daily_date[n] = TimeToString(day, TIME_DATE);
   g_daily_status[n] = status;
  }

string DailyCoverageJson()
  {
   string out = "[";
   int n = ArraySize(g_daily_symbol);
   for(int i = 0; i < n; i++)
     {
      if(i > 0)
         out += ",";
      out += "{\"symbol\":\"" + JEsc(g_daily_symbol[i]) + "\",\"date\":\"" +
             JEsc(g_daily_date[i]) + "\",\"status\":\"" + JEsc(g_daily_status[i]) + "\"}";
     }
   return out + "]";
  }

void ReadCommission()
  {
   g_commission_per_lot = -1.0;
   g_commission_samples = 0;
   g_commission_source = "null";
   g_commission_basis = "unknown";
   g_commission_multiplier = 0;
   datetime now = TimeCurrent();
   datetime from = now - (datetime)(90L * 24L * 3600L);
   if(!HistorySelect(from, now))
     {
      Print("ReadCommission HistorySelect failed err=", GetLastError());
      return;
     }
   int total = HistoryDealsTotal();
   double all_vals[];
   double entry_vals[];
   double exit_vals[];
   int n = 0;
   int entry_nonzero = 0;
   int exit_nonzero = 0;
   int other_nonzero = 0;
   for(int i = 0; i < total; i++)
     {
      ulong ticket = HistoryDealGetTicket(i);
      if(ticket == 0)
         continue;
      double vol = HistoryDealGetDouble(ticket, DEAL_VOLUME);
      if(vol <= 0.0)
         continue;
      double comm = MathAbs(HistoryDealGetDouble(ticket, DEAL_COMMISSION)) / vol;
      int idx = n;
      ArrayResize(all_vals, idx + 1);
      all_vals[idx] = comm;
      n++;
      if(comm > 0.0)
        {
         long entry = HistoryDealGetInteger(ticket, DEAL_ENTRY);
         if(entry == DEAL_ENTRY_IN)
           {
            entry_nonzero++;
            int en = ArraySize(entry_vals);
            ArrayResize(entry_vals, en + 1);
            entry_vals[en] = comm;
           }
         else if(entry == DEAL_ENTRY_OUT || entry == DEAL_ENTRY_OUT_BY)
           {
            exit_nonzero++;
            int xn = ArraySize(exit_vals);
            ArrayResize(exit_vals, xn + 1);
            exit_vals[xn] = comm;
           }
         else
            other_nonzero++;
        }
     }
   if(n <= 0)
     {
      g_commission_source = "null";
      g_commission_basis = "unknown";
      g_commission_multiplier = 0;
      Print("ReadCommission no deals in last 90 days -> commission null");
      return;
     }
   ArraySort(all_vals);
   double median_all = MedianSorted(all_vals, n);
   g_commission_source = "deals";
   g_commission_samples = n;
   if(entry_nonzero == 0 && exit_nonzero == 0 && other_nonzero == 0)
     {
      g_commission_per_lot = 0.0;
      g_commission_basis = "per_side";
      g_commission_multiplier = 2;
      Print("ReadCommission all deal commissions zero -> verified zero per_side");
      return;
     }
   if(other_nonzero > 0)
     {
      g_commission_per_lot = median_all;
      g_commission_basis = "mixed";
      g_commission_multiplier = 0;
      Print("ReadCommission ambiguous commission on other deal entries -> mixed");
      return;
     }
   if(entry_nonzero > 0 && exit_nonzero > 0)
     {
      ArraySort(entry_vals);
      ArraySort(exit_vals);
      double med_in = MedianSorted(entry_vals, entry_nonzero);
      double med_out = MedianSorted(exit_vals, exit_nonzero);
      double maxv = MathMax(med_in, med_out);
      double diff = MathAbs(med_in - med_out);
      if(maxv > 0.0 && diff <= 0.05 * maxv)
        {
         g_commission_per_lot = median_all;
         g_commission_basis = "per_side";
         g_commission_multiplier = 2;
         Print("ReadCommission entry/exit consistent -> per_side med_in=", med_in,
               " med_out=", med_out);
        }
      else
        {
         g_commission_per_lot = median_all;
         g_commission_basis = "mixed";
         g_commission_multiplier = 0;
         Print("ReadCommission entry/exit commission differs -> mixed med_in=", med_in,
               " med_out=", med_out);
        }
      return;
     }
   if(entry_nonzero > 0 && exit_nonzero == 0)
     {
      ArraySort(entry_vals);
      g_commission_per_lot = MedianSorted(entry_vals, entry_nonzero);
      g_commission_basis = "round_trip";
      g_commission_multiplier = 1;
      Print("ReadCommission entry-only commission -> round_trip samples=", entry_nonzero);
      return;
     }
   if(exit_nonzero > 0 && entry_nonzero == 0)
     {
      ArraySort(exit_vals);
      g_commission_per_lot = MedianSorted(exit_vals, exit_nonzero);
      g_commission_basis = "round_trip";
      g_commission_multiplier = 1;
      Print("ReadCommission exit-only commission -> round_trip samples=", exit_nonzero);
      return;
     }
   g_commission_per_lot = median_all;
   g_commission_basis = "mixed";
   g_commission_multiplier = 0;
   Print("ReadCommission unable to classify commission basis -> mixed");
  }

void WriteCompletion(const bool ok, const string broker,
                     const string challenge_raw, const string run_id)
  {
   string path = InpOutDir + "\\tick_spreads_complete.json";
   int h = FileOpen(path, FILE_WRITE | FILE_TXT | FILE_ANSI, 0, CP_UTF8);
   if(h == INVALID_HANDLE)
     {
      Print("WriteCompletion FileOpen fail err=", GetLastError(), " path=", path);
      return;
     }
   long login = AccountInfoInteger(ACCOUNT_LOGIN);
   string server = AccountInfoString(ACCOUNT_SERVER);
   string company = AccountInfoString(ACCOUNT_COMPANY);
   bool connected = (bool)TerminalInfoInteger(TERMINAL_CONNECTED);
   string account_currency = AccountInfoString(ACCOUNT_CURRENCY);
   string j = "{";
   j += "\"schema_version\":1,";
   j += "\"exporter_version\":\"1.0.0\",";
   j += "\"ok\":" + (ok ? "true" : "false") + ",";
   j += "\"run_id\":\"" + JEsc(run_id) + "\",";
   j += "\"challenge_echo\":\"" + JEsc(challenge_raw) + "\",";
   j += "\"broker\":\"" + JEsc(broker) + "\",";
   j += "\"terminal_connected\":" + (connected ? "true" : "false") + ",";
   j += "\"account_login\":" + IntegerToString(login) + ",";
   j += "\"account_server\":\"" + JEsc(server) + "\",";
   j += "\"account_company\":\"" + JEsc(company) + "\",";
   j += "\"account_currency\":\"" + JEsc(account_currency) + "\",";
   j += "\"trade_mode\":" + IntegerToString((int)AccountInfoInteger(ACCOUNT_TRADE_MODE)) + ",";
   j += "\"time_trade_server\":\"" + TimeToString(TimeTradeServer(), TIME_DATE | TIME_SECONDS) + "\",";
   j += "\"time_gmt\":\"" + TimeToString(TimeGMT(), TIME_DATE | TIME_SECONDS) + "\",";
   j += "\"finished_server\":\"" + TimeToString(TimeCurrent(), TIME_DATE | TIME_SECONDS) + "\",";
   j += "\"clock_rule\":\"America/New_York+7h\",";
   j += "\"clock_rule_version\":1,";
   j += "\"days\":" + IntegerToString(InpDays) + ",";
   j += "\"symbols_requested\":" + StringArrayJson(g_symbols_requested) + ",";
   j += "\"symbols_ok\":" + StringArrayJson(g_ok_symbols) + ",";
   j += "\"symbols_skipped\":" + StringArrayJson(g_skip_symbols) + ",";
   j += "\"coverage\":" + CoverageJson() + ",";
   j += "\"daily_coverage\":" + DailyCoverageJson() + ",";
   j += "\"copy_errors\":" + IntegerToString(g_total_copy_errors) + ",";
   j += "\"failed_days\":" + IntegerToString(g_total_failed_days) + ",";
   j += "\"weekday_zero_days\":" + IntegerToString(g_total_weekday_zero) + ",";
   j += "\"weekend_closed_days\":" + IntegerToString(g_total_weekend_closed) + ",";
   j += "\"invalid_quotes\":" + IntegerToString(g_total_invalid_quotes) + ",";
   j += "\"rows\":" + IntegerToString(g_total_rows) + ",";
   j += "\"csv_file\":\"" + JEsc(g_csv_name) + "\",";
   j += "\"csv_sha256\":\"" + JEsc(g_csv_sha) + "\",";
   j += "\"hist_file\":\"" + JEsc(g_hist_name) + "\",";
   j += "\"hist_sha256\":\"" + JEsc(g_hist_sha) + "\",";
   j += "\"hist_rows\":" + IntegerToString(g_hist_rows) + ",";
   j += "\"commission_usd_per_lot_per_side\":";
   if(g_commission_per_lot < 0.0)
      j += "null,";
   else
      j += DoubleToString(g_commission_per_lot, 6) + ",";
   j += "\"commission_samples\":" + IntegerToString(g_commission_samples) + ",";
   j += "\"commission_basis\":\"" + JEsc(g_commission_basis) + "\",";
   j += "\"commission_round_trip_multiplier\":" + IntegerToString(g_commission_multiplier) + ",";
   j += "\"commission_currency\":\"" + JEsc(account_currency) + "\",";
   j += "\"commission_source\":";
   if(g_commission_source == "deals")
      j += "\"deals\"";
   else
      j += "null";
   j += "}";
   FileWriteString(h, j + "\r\n");
   FileClose(h);
   Print("Wrote ", path, " ok=", ok, " rows=", g_total_rows, " run_id=", run_id);
  }

bool ExportSymbol(const string broker, const string requested,
                  const datetime from_day, const datetime to_day,
                  const int handle, const int hist_handle)
  {
   string resolved = FxResolveSymbol(broker, requested);
   if(StringLen(resolved) == 0 && SymbolSelect(requested, true))
      resolved = requested;
   if(StringLen(resolved) == 0)
     {
      Print("ExportSymbol skip ", requested, " — registry/SymbolSelect failed");
      AddString(g_skip_symbols, requested + ":unresolved");
      AddCoverage(requested, 0, 0, 0, 0, 0, 0, 0, false);
      return false;
     }
   if(!SymbolSelect(resolved, true))
     {
      Print("ExportSymbol skip ", requested, " resolved=", resolved, " not selected");
      AddString(g_skip_symbols, requested + ":not_selected");
      AddCoverage(requested, 0, 0, 0, 0, 0, 0, 0, false);
      return false;
     }
   int digits = (int)SymbolInfoInteger(resolved, SYMBOL_DIGITS);
   double point = SymbolInfoDouble(resolved, SYMBOL_POINT);
   double contract = SymbolInfoDouble(resolved, SYMBOL_TRADE_CONTRACT_SIZE);
   if(point <= 0.0)
     {
      AddString(g_skip_symbols, requested + ":bad_point");
      AddCoverage(requested, 0, 0, 0, 0, 0, 0, 0, false);
      return false;
     }
   double pip_points = (digits == 3 || digits == 5) ? 10.0 : 1.0;

   SpreadBucket *buckets[168];
   for(int i = 0; i < 168; i++)
      buckets[i] = new SpreadBucket();
   long symbol_ticks = 0;
   long requested_days = 0;
   long days_with_ticks = 0;
   long weekend_closed = 0;
   long weekday_zero = 0;
   long failed_days = 0;
   long invalid_quotes = 0;

   for(datetime day = from_day; day <= to_day; day += 86400)
     {
      requested_days++;
      ulong from_msc = (ulong)day * 1000UL;
      ulong to_msc = (ulong)(day + 86400) * 1000UL - 1UL;
      MqlTick ticks[];
      ResetLastError();
      int copied = CopyTicksRange(resolved, ticks, COPY_TICKS_INFO, from_msc, to_msc);
      int copy_err = GetLastError();
      if(copied < 0 || copy_err != 0)
        {
         failed_days++;
         AddDaily(requested, day, "failed");
         Print("CopyTicksRange fail ", resolved, " day=", TimeToString(day, TIME_DATE),
               " copied=", copied, " err=", copy_err);
         continue;
        }
      if(copied == 0)
        {
         int dow = DayOfWeekOf(day);
         if(dow == 0 || dow == 6)
           {
            weekend_closed++;
            AddDaily(requested, day, "weekend_closed");
           }
         else
           {
            weekday_zero++;
            AddDaily(requested, day, "weekday_zero");
           }
         continue;
        }
      long day_valid = 0;
      long day_invalid = 0;
      for(int ti = 0; ti < copied; ti++)
        {
         double bid = ticks[ti].bid;
         double ask = ticks[ti].ask;
         if(bid <= 0.0 || ask <= 0.0 || ask < bid)
           {
            invalid_quotes++;
            day_invalid++;
            continue;
           }
         datetime server_time = (datetime)(ticks[ti].time_msc / 1000UL);
         if(server_time <= 0)
            server_time = ticks[ti].time;
         datetime utc = ServerToUtc(server_time);
         MqlDateTime udt;
         TimeToStruct(utc, udt);
         int iso_dow = (udt.day_of_week == 0) ? 7 : udt.day_of_week;
         int bucket_idx = (iso_dow - 1) * 24 + udt.hour;
         double spread_points = (ask - bid) / point;
         buckets[bucket_idx].Add(spread_points, bid);
         symbol_ticks++;
         day_valid++;
        }
      if(day_valid > 0)
        {
         days_with_ticks++;
         if(day_invalid > 0)
            AddDaily(requested, day, "invalid_quotes");
         else
            AddDaily(requested, day, "ok");
        }
      else
        {
         int dow = DayOfWeekOf(day);
         if(dow == 0 || dow == 6)
           {
            weekend_closed++;
            AddDaily(requested, day, "weekend_closed");
           }
         else
           {
            weekday_zero++;
            AddDaily(requested, day, "invalid_quotes");
           }
        }
     }

   bool wrote_any = false;
   for(int b = 0; b < 168; b++)
     {
      SpreadBucket *bucket = buckets[b];
      if(bucket.count <= 0)
         continue;
      long n = bucket.count;
      double mean_pts = bucket.sum_spread / (double)n;
      double mean_bid = bucket.sum_bid / (double)n;
      double median_pts = bucket.Median();
      double p90_pts = bucket.P90();
      double mean_pips = mean_pts / pip_points;
      double median_pips = median_pts / pip_points;
      double p90_pips = p90_pts / pip_points;
      int iso_dow = (b / 24) + 1;
      int utc_hour = b % 24;
      string line = requested + "," + resolved + "," + IntegerToString(iso_dow) + "," +
                    IntegerToString(utc_hour) + "," + IntegerToString(bucket.count) + "," +
                    DoubleToString(mean_bid, 8) + "," +
                    DoubleToString(mean_pts, 6) + "," +
                    DoubleToString(median_pts, 6) + "," +
                    DoubleToString(p90_pts, 6) + "," +
                    DoubleToString(mean_pips, 6) + "," +
                    DoubleToString(median_pips, 6) + "," +
                    DoubleToString(p90_pips, 6) + "," +
                    IntegerToString(digits) + "," + DoubleToString(point, 8) + "," +
                    DoubleToString(contract, 2);
      FileWriteString(handle, line + "\r\n");
      g_total_rows++;
      for(int bi = 0; bi < SPREAD_MAX_BINS; bi++)
        {
         if(bucket.bins[bi] <= 0)
            continue;
         double bin_pts = (double)bi / SPREAD_BIN_SCALE;
         double bin_pips = bin_pts / pip_points;
         string hline = requested + "," + resolved + "," + IntegerToString(iso_dow) + "," +
                        IntegerToString(utc_hour) + "," + DoubleToString(bin_pts, 3) + "," +
                        DoubleToString(bin_pips, 6) + "," + IntegerToString(bucket.bins[bi]);
         FileWriteString(hist_handle, hline + "\r\n");
         g_hist_rows++;
        }
      wrote_any = true;
     }
   for(int i = 0; i < 168; i++)
      delete buckets[i];

   g_total_copy_errors += failed_days;
   g_total_failed_days += failed_days;
   g_total_weekday_zero += weekday_zero;
   g_total_weekend_closed += weekend_closed;
   g_total_invalid_quotes += invalid_quotes;
   bool eligible = (symbol_ticks > 0 && failed_days == 0 && weekday_zero == 0 &&
                    invalid_quotes == 0);
   AddCoverage(requested, requested_days, days_with_ticks, weekend_closed,
               weekday_zero, failed_days, invalid_quotes, symbol_ticks, eligible);
   if(wrote_any && eligible)
     {
      AddString(g_ok_symbols, requested);
      Print("ExportTickSpreads ", requested, " resolved=", resolved,
            " ticks=", symbol_ticks, " days_with_ticks=", days_with_ticks,
            " weekend_closed=", weekend_closed, " failed_days=", failed_days);
     }
   else
     {
      string reason = (symbol_ticks <= 0 ? ":no_ticks" : ":incomplete_coverage");
      AddString(g_skip_symbols, requested + reason);
      Print("ExportTickSpreads skip ", requested, " reason=", reason,
            " ticks=", symbol_ticks, " failed_days=", failed_days,
            " weekday_zero=", weekday_zero, " invalid_quotes=", invalid_quotes);
     }
   return wrote_any && eligible;
  }

void OnStart()
  {
   string broker = InpBroker;
   StringTrimLeft(broker);
   StringTrimRight(broker);
   StringToLower(broker);
   if(StringLen(broker) == 0)
     {
      Print("FATAL: InpBroker is required");
      return;
     }
   if(InpDays <= 0)
     {
      Print("FATAL: InpDays must be positive");
      return;
     }
   FolderCreate("mt5_arch");
   FolderCreate(InpOutDir);

   string challenge_raw = ReadTextFileRaw(InpChallengeFile);
   string run_id = ExtractJsonString(challenge_raw, "run_id");
   if(StringLen(run_id) == 0)
     {
      Print("FATAL: missing/invalid tick challenge run_id path=", InpChallengeFile);
      WriteCompletion(false, broker, challenge_raw, "");
      return;
     }

   datetime now = TimeCurrent();
   // Exactly InpDays completed server dates; exclude the unfinished current day.
   datetime to_day = StartOfDay(now) - 86400;
   datetime from_day = to_day - (datetime)((long)(InpDays - 1) * 86400L);

   string csv_name = "tick_spreads_" + broker + "_" + DateTag(from_day) + "_" +
                     DateTag(to_day) + ".csv";
   string csv_path = InpOutDir + "\\" + csv_name;
   string hist_name = "tick_spread_hist_" + broker + "_" + DateTag(from_day) + "_" +
                      DateTag(to_day) + ".csv";
   string hist_path = InpOutDir + "\\" + hist_name;
   int hcsv = FileOpen(csv_path, FILE_WRITE | FILE_TXT | FILE_ANSI, 0, CP_UTF8);
   if(hcsv == INVALID_HANDLE)
     {
      Print("FATAL: CSV open fail err=", GetLastError(), " path=", csv_path);
      WriteCompletion(false, broker, challenge_raw, run_id);
      return;
     }
   int hhist = FileOpen(hist_path, FILE_WRITE | FILE_TXT | FILE_ANSI, 0, CP_UTF8);
   if(hhist == INVALID_HANDLE)
     {
      FileClose(hcsv);
      Print("FATAL: histogram CSV open fail err=", GetLastError(), " path=", hist_path);
      WriteCompletion(false, broker, challenge_raw, run_id);
      return;
     }
   FileWriteString(hcsv,
      "symbol,broker_symbol,weekday,utc_hour,tick_count,mean_bid,mean_spread_points," +
      "median_spread_points,p90_spread_points,mean_spread_pips,median_spread_pips," +
      "p90_spread_pips,digits,point,contract_size\r\n");
   FileWriteString(hhist,
      "symbol,broker_symbol,weekday,utc_hour,spread_bin_points,spread_bin_pips,count\r\n");

   string requested_list[];
   int ns = StringSplit(InpSymbols, ',', requested_list);
   for(int i = 0; i < ns; i++)
     {
      string req = requested_list[i];
      StringTrimLeft(req);
      StringTrimRight(req);
      StringToUpper(req);
      if(StringLen(req) == 0)
         continue;
      AddString(g_symbols_requested, req);
      ExportSymbol(broker, req, from_day, to_day, hcsv, hhist);
     }
   FileClose(hcsv);
   FileClose(hhist);

   ReadCommission();
   g_csv_name = csv_name;
   g_csv_sha = Sha256File(csv_path);
   g_hist_name = hist_name;
   g_hist_sha = Sha256File(hist_path);
   bool ok = (g_total_rows > 0 && StringLen(g_csv_sha) == 64 &&
              g_hist_rows > 0 && StringLen(g_hist_sha) == 64 &&
              ArraySize(g_skip_symbols) == 0 && g_total_failed_days == 0 &&
              g_total_weekday_zero == 0 && g_total_copy_errors == 0);
   WriteCompletion(ok, broker, challenge_raw, run_id);
   Print("ExportTickSpreads done ok=", ok, " rows=", g_total_rows,
         " symbols_ok=", ArraySize(g_ok_symbols),
         " skipped=", ArraySize(g_skip_symbols),
         " failed_days=", g_total_failed_days,
         " weekday_zero=", g_total_weekday_zero,
         " NO ORDERS");
  }
//+------------------------------------------------------------------+
