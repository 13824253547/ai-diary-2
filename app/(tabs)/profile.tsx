import {Ionicons} from '@expo/vector-icons';
import {Alert,Image,Linking,Pressable,StyleSheet,Text,View,ScrollView} from 'react-native';
import {useRouter} from 'expo-router';
import {LinearGradient} from 'expo-linear-gradient';
import {Screen} from '../../src/components/layout/screen';
import {Section} from '../../src/components/common/design-ui';
import {BottomTabs} from '../../src/components/navigation/bottom-tabs';
import {useAppStore,getDiaryStatistics,getHistoryGroups} from '../../src/store/use-app-store';
import {art} from '../../src/theme/assets';
import {colors} from '../../src/theme/tokens';
import {GrowthEntryCard} from '../../src/components/profile/growth-entry-card';
const monthlyCovers=[art.bookOrange,art.bookBlue,art.bookGreen,art.bookPink];
const monthlyCoverColors=['#FFA132','#84C5E6','#B5CE75','#EABFC1'];
const privacyPolicyUrl='https://www.comiaite.com/privacy-policy';
export default function Profile(){
 const router=useRouter();
 const diaries=useAppStore(s=>s.diaries);
 const count=getDiaryStatistics(diaries).diaries;
 const historyGroups=getHistoryGroups(diaries).slice(0,4);
 const openPrivacyPolicy=()=>{void Linking.openURL(privacyPolicyUrl).catch(()=>Alert.alert('暂时无法打开','请稍后重试查看隐私政策。'))};
 return <Screen footer={<BottomTabs current="profile" />}>
 <View style={s.user}><View style={s.avatar}><Ionicons name="person-outline" size={34} color={colors.textSecondary}/></View><View style={{gap:8}}><Text style={s.name}>个人主页</Text><Text style={s.small}>查看你的日记与成长记录</Text></View></View>
 <Pressable onPress={()=>router.push('/(tabs)/memories')}><LinearGradient colors={['#FF9D2D','#FFDDA4']} start={{x:0,y:0}} end={{x:1,y:1}} style={s.world}><View style={{zIndex:1,gap:12}}><Text style={s.white}>我的小世界</Text><Text style={{color:'white',fontSize:13}}>已积累 {count} 篇记录</Text><View style={s.pill}><Text style={s.small}>回忆足迹 ›</Text></View></View><Image source={art.world} resizeMode="contain" style={s.worldArt}/></LinearGradient></Pressable>
 <GrowthEntryCard onPress={()=>router.push('/profile/insights')}/>
 <Section title="月度装订" action="查看全部" onPress={()=>router.push('/profile/monthly')}/>{historyGroups.length>0?<ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{gap:10}}>{historyGroups.map((group,i)=><Pressable key={group.id} accessibilityLabel={`打开${group.label}月度装订`} onPress={()=>router.push({pathname:'/profile/monthly',params:{month:group.id.replace('history-','')}})} style={s.monthlyBook}><Image source={monthlyCovers[i%monthlyCovers.length]} style={s.monthlyCoverImage} resizeMode="cover"/><View pointerEvents="none" style={[s.monthlyCoverLabel,{backgroundColor:monthlyCoverColors[i%monthlyCoverColors.length]}]}><Text style={s.monthlyCoverTitle}>AI日记</Text><Text style={s.monthlyCoverMonth}>{group.label}</Text></View></Pressable>)}</ScrollView>:null}
 <View style={s.settings}>
   <SettingsRow label="账号管理" hint="修改密码、退出登录、注销账号" icon="person-circle-outline" onPress={()=>router.push('/profile/account')}/>
   <SettingsRow label="已屏蔽的作者" icon="ban-outline" onPress={()=>router.push('/profile/blocked-authors')}/>
   <SettingsRow label="隐私政策" icon="document-text-outline" role="link" onPress={openPrivacyPolicy}/>
 </View>
 </Screen>
}

function SettingsRow({label,hint,icon,role='button',onPress}:{
 label:string;hint?:string;icon:keyof typeof Ionicons.glyphMap;role?:'button'|'link';onPress:()=>void;
}){
 return <Pressable accessibilityRole={role} accessibilityLabel={label} accessibilityHint={hint} onPress={onPress} style={({pressed})=>[s.settingsRow,pressed&&s.settingsRowPressed]}>
   <View style={s.settingsIcon}><Ionicons name={icon} size={18} color={colors.textSecondary}/></View>
   <Text style={s.settingsLabel}>{label}</Text>
   <Ionicons name="chevron-forward" size={18} color={colors.textSecondary}/>
 </Pressable>
}

const s=StyleSheet.create({
 user:{flexDirection:'row',gap:14,alignItems:'center',marginBottom:8},
 avatar:{width:67,height:67,borderRadius:40,backgroundColor:colors.surfaceAlt,alignItems:'center',justifyContent:'center'},
 name:{fontSize:19,fontWeight:'600',color:colors.textPrimary},
 small:{fontSize:13,color:colors.textSecondary,lineHeight:22},
 world:{height:213,borderRadius:22,padding:20,overflow:'hidden'},
 worldArt:{position:'absolute',width:230,height:230,right:-8,bottom:-22},
 white:{fontSize:28,fontWeight:'700',color:'white'},
 pill:{alignSelf:'flex-start',backgroundColor:'#FFF9EE',borderRadius:25,paddingHorizontal:15,paddingVertical:7,marginTop:35},
 monthlyBook:{width:87,height:128,borderRadius:7,overflow:'hidden'},
 monthlyCoverImage:{width:'100%',height:'100%'},
 monthlyCoverLabel:{position:'absolute',top:0,left:0,right:0,height:'34%',paddingHorizontal:8,paddingTop:7,gap:2},
 monthlyCoverTitle:{fontSize:18,color:'#fff',fontWeight:'600'},
 monthlyCoverMonth:{color:'#fff',fontSize:9},
 settings:{marginTop:8},
 settingsRow:{minHeight:56,flexDirection:'row',alignItems:'center',gap:12,paddingVertical:12,borderTopWidth:1,borderTopColor:colors.border},
 settingsRowPressed:{opacity:0.75},
 settingsIcon:{width:32,height:32,borderRadius:16,backgroundColor:colors.surfaceAlt,alignItems:'center',justifyContent:'center'},
 settingsLabel:{flex:1,fontSize:15,color:colors.textPrimary},
});
