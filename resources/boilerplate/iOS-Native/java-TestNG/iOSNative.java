import io.appium.java_client.ios.IOSDriver;
import io.appium.java_client.ios.IOSElement;
import io.appium.java_client.remote.IOSMobileCapabilityType;
import io.appium.java_client.remote.MobileCapabilityType;
import org.testng.annotations.*;
import io.appium.java_client.MobileBy;
import org.openqa.selenium.By;
import org.openqa.selenium.WebElement;
import org.openqa.selenium.support.ui.ExpectedConditions;
import org.openqa.selenium.support.ui.WebDriverWait;
import org.openqa.selenium.ScreenOrientation;
import org.openqa.selenium.remote.DesiredCapabilities;

import java.net.MalformedURLException;
import java.net.URL;

public class LocaliOSTest {

    protected IOSDriver<IOSElement> driver = null;
    DesiredCapabilities dc = new DesiredCapabilities();
    private String accessKey = "[Enter Your Access key here]";

    @BeforeMethod
    public void setUp() throws MalformedURLException {
        dc.setCapability("digitalai:testName", "[Enter Test Name here]");
        dc.setCapability("digitalai:accessKey", accessKey);
        dc.setCapability("digitalai:deviceQuery", "@os='ios' and @category='[Enter PHONE/TABLET here]'");
        dc.setCapability(MobileCapabilityType.APP, "[APP_CLOUD_REF]");
        dc.setCapability(IOSMobileCapabilityType.BUNDLE_ID, "[BUNDLE_ID]");
        // "Detected dialect: OSS" at startup is expected on Appium Grid (JSON Wire Protocol); an Appium Server project reports W3C.
        driver = new IOSDriver<>(new URL("[Enter Instance here]/wd/hub"), dc);
    }

    // Explicit wait (presence; 20 s) used instead of an implicit wait — never mix the two. Selenium 3 signature:
    // java-client 7.x (required by the Appium Grid) pulls Selenium 3.141, whose WebDriverWait takes seconds as a long.
    private WebElement find(By by) {
        return new WebDriverWait(driver, 20).until(ExpectedConditions.presenceOfElementLocated(by));
    }

    @Test
    public void [TEST_METHOD]() {
        // [BEGIN_DEMO_STEPS]
        // Use case: log in to the ExperiBank sample app and send a payment to Switzerland.
        // Expected outcome: the payment is confirmed and the app is back on its home screen.
        driver.rotate(ScreenOrientation.PORTRAIT);
        find(MobileBy.AccessibilityId("usernameTextField")).sendKeys("company");  // Enter the user name -> expect: the field holds it
        find(MobileBy.AccessibilityId("passwordTextField")).sendKeys("company");  // Enter the password (the report records typed text: use a test-only account) -> expect: the field holds it
        find(MobileBy.AccessibilityId("loginButton")).click();  // Log in -> expect: the home screen with Make Payment
        find(MobileBy.AccessibilityId("makePaymentButton")).click();  // Open Make Payment -> expect: the payment form
        find(MobileBy.AccessibilityId("phoneTextField")).sendKeys("0501234567");  // Enter the phone number -> expect: the field holds it
        find(MobileBy.AccessibilityId("nameTextField")).sendKeys("John Snow");  // Enter the payee name -> expect: the field holds it
        find(MobileBy.AccessibilityId("amountTextField")).sendKeys("50");  // Enter the amount -> expect: the field holds it
        find(MobileBy.AccessibilityId("countryButton")).click();  // Open the country list -> expect: the list of countries
        find(MobileBy.AccessibilityId("Switzerland")).click();  // Pick Switzerland -> expect: the form shows Switzerland
        find(MobileBy.AccessibilityId("sendPaymentButton")).click();  // Send the payment -> expect: a confirmation dialog
        find(MobileBy.AccessibilityId("Yes")).click();  // Confirm the payment -> expect: back on the home screen
        // [END_DEMO_STEPS]
    }

    @AfterMethod
    public void tearDown() {
        if (driver == null) return;
        try {
            System.out.println("Report URL: " + driver.getCapabilities().getCapability("digitalai:reportUrl"));
            System.out.println("Report Test ID: " + driver.getCapabilities().getCapability("digitalai:reportTestId"));
        } catch (Exception ignored) {}
        try {
            driver.quit();
        } catch (Exception ignored) {}
    }
}
