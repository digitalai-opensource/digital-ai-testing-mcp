import io.appium.java_client.android.AndroidDriver;
import io.appium.java_client.android.options.UiAutomator2Options;
import org.testng.annotations.*;
import org.openqa.selenium.By;
import org.openqa.selenium.WebElement;
import org.openqa.selenium.support.ui.ExpectedConditions;
import org.openqa.selenium.support.ui.WebDriverWait;

import java.net.MalformedURLException;
import java.net.URI;
import java.time.Duration;

public class LocalAndroidTest {

    private AndroidDriver driver;

    @BeforeMethod
    public void setUp() throws MalformedURLException {
        UiAutomator2Options options = new UiAutomator2Options();
        options.setCapability("digitalai:testName", "[Enter Test Name here]");
        options.setCapability("digitalai:accessKey", "[Enter Your Access key here]");
        options.setCapability("digitalai:deviceQuery", "@os='android' and @category='[Enter PHONE/TABLET here]'");
        options.setApp("[APP_CLOUD_REF]");
        options.setAppPackage("[APP_PACKAGE]");
        options.setAppActivity("[APP_ACTIVITY]");
        options.setCapability("autoDismissAlerts", true);
        // Grants every permission the app declares at install; remove it to test the permission prompts themselves.
        options.setCapability("autoGrantPermissions", true);
        // System-level overlays (charging dialog, USB prompt) are NOT caught by autoDismissAlerts.
        // If they block tests, call after driver init:
        //   driver.executeScript("mobile: shell", Map.of("command","am","args",List.of("broadcast","-a","android.intent.action.CLOSE_SYSTEM_DIALOGS")));
        driver = new AndroidDriver(URI.create("[Enter Instance here]/wd/hub").toURL(), options);
    }

    // Explicit wait: polls until the element is visible (20 s), then returns it. Used instead of an implicit wait —
    // never mix the two (every miss then waits implicit + explicit, and the real timeout becomes unpredictable).
    private WebElement find(By by) {
        return new WebDriverWait(driver, Duration.ofSeconds(20)).until(ExpectedConditions.visibilityOfElementLocated(by));
    }

    @Test
    public void [TEST_METHOD]() {
        // [BEGIN_DEMO_STEPS]
        // Use case: log in to the ExperiBank sample app and send a payment to Switzerland.
        // Expected outcome: the payment is confirmed and the app is back on its home screen.
        find(By.id("com.experitest.ExperiBank:id/usernameTextField")).sendKeys("company");  // Enter the user name -> expect: the field holds it
        find(By.id("com.experitest.ExperiBank:id/passwordTextField")).sendKeys("company");  // Enter the password (the report records typed text: use a test-only account) -> expect: the field holds it
        find(By.id("com.experitest.ExperiBank:id/loginButton")).click();  // Log in -> expect: the home screen with Make Payment
        find(By.id("com.experitest.ExperiBank:id/makePaymentButton")).click();  // Open Make Payment -> expect: the payment form
        find(By.id("com.experitest.ExperiBank:id/phoneTextField")).sendKeys("0501234567");  // Enter the phone number -> expect: the field holds it
        find(By.id("com.experitest.ExperiBank:id/nameTextField")).sendKeys("John Snow");  // Enter the payee name -> expect: the field holds it
        find(By.id("com.experitest.ExperiBank:id/amountTextField")).sendKeys("50");  // Enter the amount -> expect: the field holds it
        find(By.id("com.experitest.ExperiBank:id/countryButton")).click();  // Open the country list -> expect: the list of countries
        find(By.xpath("//*[@text='Switzerland']")).click();  // Pick Switzerland -> expect: the form shows Switzerland
        find(By.id("com.experitest.ExperiBank:id/sendPaymentButton")).click();  // Send the payment -> expect: a confirmation dialog
        find(By.id("android:id/button1")).click();  // Confirm the payment -> expect: back on the home screen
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
